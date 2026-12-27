//! A DM key change needs a fresh confirmation with the password (crates/server/src/reauth.rs,
//! routes/auth/password.rs `confirm`): the app names the change (setting up, removing which
//! computer, or starting over, and the new key), the person enters their password, and if it is
//! this account's the server gives a grant good for that one change, by that session, once, for a
//! few minutes. Confirmations are counted per computer, so no other session holds off the
//! person's own.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::accounts::{auth_key, user_with_password};
use flux_server::config::Config;
use serde_json::{json, Value};
use std::time::Duration;

async fn setup_with(config: Config) -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    (common::serve(pool.clone(), config), pool)
}

async fn setup() -> (TestServer, sqlx::SqlitePool) {
    setup_with(common::test_config()).await
}

/// The key a test calls `name`: a different valid key for each.
fn k(name: &str) -> String {
    let names = ["a0", "a1", "a2", "a3", "old", "new"];
    common::public_key(names.iter().position(|n| *n == name).expect("a known name") as u64)
}

fn backup(expected: i64, key: &str) -> Value {
    common::as_computer(json!({
        "expectedVersion": expected, "publicKey": k(key), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": format!("ring-for-{key}"), "pastPublicKeys": [],
    }))
}

/// A version that starts over with a new key.
fn start_over(expected: i64, key: &str) -> Value {
    let mut body = backup(expected, key);
    body["signOutOthers"] = json!(true);
    body
}

async fn put(server: &TestServer, token: &str, body: &Value, grant: Option<&str>) -> (StatusCode, Value) {
    common::bind(server, token, body).await;
    let mut req = server.put("/api/users/me/dm-key-backup").authorization_bearer(token);
    if let Some(grant) = grant {
        req = req.add_header("x-flux-reauth", grant.to_string());
    }
    let res = req.json(body).await;
    (res.status_code(), res.json())
}

/// Confirms the change `body` is with the password of `whose` (common::accounts).
async fn confirm(server: &TestServer, token: &str, whose: &str, body: &Value) -> (StatusCode, Value) {
    let res = server
        .post("/api/auth/password/confirm")
        .authorization_bearer(token.to_string())
        .json(&json!({ "authKey": auth_key(whose), "binding": common::binding_for(body) }))
        .await;
    (res.status_code(), serde_json::from_str(&res.text()).unwrap_or(Value::Null))
}

/// Alice's grant, with her password, for the change `body` is.
async fn grant(server: &TestServer, token: &str, body: &Value) -> String {
    let (status, answer) = confirm(server, token, "alice", body).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer["grant"].as_str().unwrap().to_string()
}

/// Sets the account up with `key`, with the approval setting up needs (here a test deployment's).
async fn set_up_with(server: &TestServer, token: &str, key: &str) {
    let grant = common::grant_for(server, token, &backup(0, key)).await;
    assert_eq!(put(server, token, &backup(0, key), Some(&grant)).await.0, StatusCode::OK);
}

/// A user whose account is set up with key `a1` (version 1).
async fn set_up(server: &TestServer, pool: &sqlx::SqlitePool) -> String {
    let (_, token) = user_with_password(pool, "alice").await;
    set_up_with(server, &token, "a1").await;
    token
}

/// Setting up fixes the key contacts warn about from then on, so it needs the confirmation too; a
/// stolen session can't set an account up with a key of its own.
#[tokio::test]
async fn setting_up_needs_the_approval_too() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let (status, body) = put(&server, &token, &backup(0, "a1"), None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    // A confirmation to set up with another key isn't one for this key.
    let other = grant(&server, &token, &backup(0, "a2")).await;
    assert_eq!(put(&server, &token, &backup(0, "a1"), Some(&other)).await.0, StatusCode::FORBIDDEN);
    let grant = grant(&server, &token, &backup(0, "a1")).await;
    assert_eq!(put(&server, &token, &backup(0, "a1"), Some(&grant)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_key_change_needs_the_password_in_a_fresh_confirmation() {
    let (server, pool) = setup().await;
    let token = set_up(&server, &pool).await;
    // A later version with the same key needs none.
    assert_eq!(put(&server, &token, &backup(1, "a1"), None).await.0, StatusCode::OK);

    // A new key is refused without a fresh confirmation.
    let (status, body) = put(&server, &token, &start_over(2, "a2"), None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    assert_eq!(put(&server, &token, &start_over(2, "a2"), Some("made-up")).await.0, StatusCode::FORBIDDEN);

    // The wrong password confirms nothing.
    let (status, body) = confirm(&server, &token, "guess", &start_over(2, "a2")).await;
    assert_eq!((status, body.get("grant")), (StatusCode::UNAUTHORIZED, None));
    let (status, body) = confirm(&server, &token, "alice", &start_over(2, "a2")).await;
    assert_eq!(status, StatusCode::OK);
    let grant = body["grant"].as_str().unwrap().to_string();

    assert_eq!(put(&server, &token, &start_over(2, "a2"), Some(&grant)).await.0, StatusCode::OK);
    // One key change per confirmation.
    assert_eq!(put(&server, &token, &start_over(3, "a3"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    let current: Option<String> = sqlx::query_scalar(r#"SELECT public_key FROM "user""#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(current, Some(k("a2")));
}

/// A grant allows the change it was asked for and nothing else: not another key, not removing
/// another computer, not a removal instead of a start over or the other way round.
#[tokio::test]
async fn a_grant_allows_only_the_change_it_was_asked_for() {
    let (server, pool) = setup().await;
    let token = set_up(&server, &pool).await;
    let mut remove_laptop = backup(1, "a2");
    remove_laptop["removeDevices"] = json!(["laptop-000000000"]);
    let grant = grant(&server, &token, &remove_laptop).await;
    let mut remove_mac = backup(1, "a2");
    remove_mac["removeDevices"] = json!(["mac-000000000000"]);
    let mut other_key = remove_laptop.clone();
    other_key["publicKey"] = json!(k("a3"));
    for wrong in [remove_mac, other_key, start_over(1, "a2")] {
        assert_eq!(put(&server, &token, &wrong, Some(&grant)).await.0, StatusCode::FORBIDDEN, "{wrong}");
    }
    assert_eq!(put(&server, &token, &remove_laptop, Some(&grant)).await.0, StatusCode::OK);
}

/// Confirming is limited per user: one person's don't hold off another's.
#[tokio::test]
async fn approvals_are_limited_per_user() {
    let config = Config { approval_starts_per_minute: 2, ..common::test_config() };
    let (server, pool) = setup_with(config).await;
    let alice = set_up(&server, &pool).await;
    let (_, bob) = user_with_password(&pool, "bob").await;
    for _ in 0..2 {
        assert_eq!(confirm(&server, &alice, "alice", &start_over(1, "a2")).await.0, StatusCode::OK);
    }
    assert_eq!(confirm(&server, &alice, "alice", &start_over(1, "a2")).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(confirm(&server, &bob, "bob", &start_over(1, "a2")).await.0, StatusCode::OK);
}

/// Confirmations are counted per computer of the account, and per other session and all of those
/// together; the user's ceiling holds back everything but each computer's first ones in a minute.
#[tokio::test]
async fn approvals_count_per_computer_and_other_sessions_together() {
    let config = Config {
        approval_starts_per_minute: 2,
        approval_starts_by_others_per_minute: 3,
        approval_starts_per_user_per_minute: 3,
        approval_starts_reserved_per_minute: 1,
        ..common::test_config()
    };
    let (server, pool) = setup_with(config).await;
    // Set up with the backup key sealed for the Mac: its session is one of the account's computers.
    let (_, mac) = user_with_password(&pool, "alice").await;
    let mut first = backup(0, "a1");
    first["deviceKeys"] = json!({ "test-computer-00": "c2VhbGVk" });
    let grant = common::grant_for(&server, &mac, &first).await;
    assert_eq!(put(&server, &mac, &first, Some(&grant)).await.0, StatusCode::OK);
    let alice: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'alice'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    let (s1, s2) = (
        flux_server::auth::create_session(&pool, &alice).await.unwrap(),
        flux_server::auth::create_session(&pool, &alice).await.unwrap(),
    );
    let change = start_over(1, "a2");
    let start = |token: &String| {
        let (server, change, token) = (&server, &change, token.clone());
        async move { confirm(server, &token, "alice", change).await.0 }
    };
    // Each other session has its own budget, and all of them one together.
    assert_eq!(start(&s1).await, StatusCode::OK);
    assert_eq!(start(&s1).await, StatusCode::OK);
    assert_eq!(start(&s1).await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(start(&s2).await, StatusCode::OK);
    assert_eq!(start(&s2).await, StatusCode::TOO_MANY_REQUESTS);
    // The user's ceiling is full; the Mac's first confirmation goes all the same, its second doesn't.
    assert_eq!(start(&mac).await, StatusCode::OK);
    assert_eq!(start(&mac).await, StatusCode::TOO_MANY_REQUESTS);
}

/// Another account's password, right for that account, confirms nothing on Alice's session: it is
/// checked against the account of the session's user.
#[tokio::test]
async fn another_accounts_password_gets_nothing() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    user_with_password(&pool, "mallory").await;
    let (status, body) = confirm(&server, &token, "mallory", &start_over(1, "a2")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(body.get("grant").is_none());
    // Not signed in to Flux, nothing at all.
    server
        .post("/api/auth/password/confirm")
        .json(&json!({ "authKey": auth_key("alice"), "binding": common::binding_for(&start_over(1, "a2")) }))
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_grant_is_for_the_session_that_asked_and_expires() {
    let config = Config {
        reauth_window: Duration::from_millis(400),
        ..common::test_config()
    };
    let (server, pool) = setup_with(config).await;
    let (user_id, token) = user_with_password(&pool, "alice").await;
    // A second session of the same account: say, a copy of a stolen token's session would be
    // the same session, but any other session isn't.
    let other_session = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    let (_, bob) = user_with_password(&pool, "bob").await;
    for t in [&token, &bob] {
        set_up_with(&server, t, "old").await;
    }
    let grant = grant(&server, &token, &start_over(1, "new")).await;

    assert_eq!(put(&server, &other_session, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &bob, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(put(&server, &token, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn only_test_deployments_skip_the_password() {
    let config = Config {
        auth_secret: "a-real-secret".into(),
        ..common::test_config()
    };
    let (server, pool) = setup_with(config).await;
    let (_, token) = user_with_password(&pool, "alice").await;
    server
        .post("/api/auth/test-reauth")
        .authorization_bearer(&token)
        .json(&common::binding_for(&start_over(1, "a2")))
        .await
        .assert_status(StatusCode::NOT_FOUND);
}

/// Review 5 (R5-2). Confirmations are counted per user, every session of the user together, and
/// each counts whatever becomes of it. So a session the person doesn't hold (the stolen laptop's,
/// before it is removed, or a fresh sign-in from its browser) that tries a password now and then
/// would keep the count full, and the person's own computer could never confirm the removal of the
/// laptop. The thief's wrong passwords are counted against its own session only.
#[tokio::test]
async fn review5_a_stolen_session_cant_hold_off_the_approval_that_removes_it() {
    // The limit as deployed (config.rs).
    let per_minute = Config::default().approval_starts_per_minute;
    let config = Config { approval_starts_per_minute: per_minute, ..common::test_config() };
    let (server, pool) = setup_with(config).await;
    let mac = set_up(&server, &pool).await;
    let alice: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'alice'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    let thief = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    // The thief tries passwords it doesn't know, a few a minute: each is checked and refused.
    for _ in 0..per_minute {
        assert_eq!(confirm(&server, &thief, "guess", &start_over(1, "a2")).await.0, StatusCode::UNAUTHORIZED);
    }
    // On her Mac, Alice confirms the removal of the stolen laptop.
    let mut remove_laptop = backup(1, "a3");
    remove_laptop["removeDevices"] = json!(["laptop-000000000"]);
    let (status, answer) = confirm(&server, &mac, "alice", &remove_laptop).await;
    assert_eq!(status, StatusCode::OK, "Alice's own confirmation to remove the laptop is refused: {answer}");
}

/// A rotation: a new account key that keeps every computer (the app makes one when it moves its
/// keys to a vault a password change dropped). Its confirmation allows exactly that: not a removal,
/// not a start over; theirs don't allow a rotation; and a rotation that leaves a computer out is
/// refused, without using its confirmation up.
#[tokio::test]
async fn a_rotation_keeps_every_computer() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let both = json!({ "test-computer-00": "c2VhbGVk", "laptop-000000000": "c2VhbGVk" });
    let mut first = backup(0, "a1");
    first["deviceKeys"] = both.clone();
    let setup = common::grant_for(&server, &token, &first).await;
    assert_eq!(put(&server, &token, &first, Some(&setup)).await.0, StatusCode::OK);

    let mut rotate = backup(1, "a2");
    rotate["deviceKeys"] = both.clone();
    assert_eq!(common::binding_for(&rotate), json!({ "action": "rotate", "keyId": common::key_id(&k("a2")) }));
    let (status, body) = put(&server, &token, &rotate, None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    // A start over's or a removal's confirmation, to the same key, isn't one for a rotation.
    let mut remove = backup(1, "a2");
    remove["removeDevices"] = json!(["laptop-000000000"]);
    let start_over_grant = grant(&server, &token, &start_over(1, "a2")).await;
    let removal_grant = grant(&server, &token, &remove).await;
    for other in [&start_over_grant, &removal_grant] {
        assert_eq!(put(&server, &token, &rotate, Some(other)).await.0, StatusCode::FORBIDDEN);
    }
    // The rotation's own allows neither of those.
    let rotation = grant(&server, &token, &rotate).await;
    assert_eq!(put(&server, &token, &remove, Some(&rotation)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &token, &start_over(1, "a2"), Some(&rotation)).await.0, StatusCode::FORBIDDEN);
    // Leaving the laptop out is a removal, not a rotation: refused, and the confirmation is kept.
    let mut drops = rotate.clone();
    drops["deviceKeys"] = json!({ "test-computer-00": "c2VhbGVk" });
    assert_eq!(put(&server, &token, &drops, Some(&rotation)).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(put(&server, &token, &rotate, Some(&rotation)).await.0, StatusCode::OK);
    let (current, sealed): (Option<String>, String) = sqlx::query_as(
        r#"SELECT u.public_key, b.device_keys FROM "user" u JOIN dm_key_backups b ON b.user_id = u.id
           ORDER BY b.version DESC LIMIT 1"#,
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(current, Some(k("a2")));
    assert_eq!(serde_json::from_str::<Value>(&sealed).unwrap(), both);
    // Used once.
    let mut again = backup(2, "a3");
    again["deviceKeys"] = both;
    assert_eq!(put(&server, &token, &again, Some(&rotation)).await.0, StatusCode::FORBIDDEN);
}
