//! Signing in and confirming it's you with the Athion password (crates/server/src/routes/auth/
//! password.rs). Every route checks what it is given and relays only that to Athion's
//! /api/auth/flux/* with the app secret (tests/common/athion.rs fakes Athion, and fails any test
//! whose server sends it a password); signing in starts a session and hands back the DM vault, and
//! a confirmation that names a key change gives the grant the key backup takes, within the budgets.
//! The vault's status (its epoch, and whether there is one) is the session's own account's, kept
//! a short while. Each key check names the Flux session to Athion, and the vault's epoch (the
//! times Athion dropped it) is taken in from every answer that names it: a newer one ends every
//! session of the user but the one that just proved the password.

mod common;

use axum::{
    http::StatusCode,
    routing::{get, post as post_route},
    Json, Router,
};
use axum_test::TestServer;
use common::athion::{self, Account, Athion, PASSWORD};
use common::ws_helpers::{drain_messages, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

/// The authKey derived from `name`'s password (common::athion: each account's is its username's).
fn key(name: &str) -> String {
    athion::auth_key(name)
}

async fn setup_with(accounts: Vec<Account>, config: Config) -> (TestServer, sqlx::SqlitePool, Athion) {
    let athion = Athion::serve(accounts).await;
    let pool = common::setup_test_db().await;
    let config = Config { athion_url: athion.url.clone(), ..config };
    (common::serve(pool.clone(), config), pool, athion)
}

/// Alice's account has a DM vault (after two resets by email), Bob's none yet.
fn alice() -> Account {
    let mut alice = Account::new("alice");
    alice.dm_vault = Some(athion::dm_vault(1));
    alice.epoch = 2;
    alice
}

async fn setup() -> (TestServer, sqlx::SqlitePool, Athion) {
    setup_with(vec![alice(), Account::new("bob")], common::test_config()).await
}

/// POSTs `body` to /api/auth/password/`route`, as `token`'s session if given: the status and the
/// answer (null if it isn't JSON).
async fn post(server: &TestServer, route: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    let mut request = server.post(&format!("/api/auth/password/{route}"));
    if let Some(token) = token {
        request = request.authorization_bearer(token.to_string());
    }
    let response = request.json(&body).await;
    (response.status_code(), serde_json::from_str(&response.text()).unwrap_or(Value::Null))
}

fn sign_in(login: &str, auth_key: &str) -> Value {
    json!({ "login": login, "authKey": auth_key })
}

/// The binding for setting up (or starting over) with the test key `n`.
fn binding(action: &str, n: u64) -> Value {
    json!({ "action": action, "keyId": common::key_id(&common::public_key(n)) })
}

/// `name`'s Flux account (`name@test.com`) and a session, the account's vault epoch already known
/// here as `epoch` (a session from after the last password change).
async fn signed_in_at(pool: &sqlx::SqlitePool, name: &str, epoch: i64) -> (String, String) {
    let (id, token) = common::create_test_user(pool, name).await;
    sqlx::query(r#"UPDATE "user" SET vault_epoch = ? WHERE id = ?"#)
        .bind(epoch)
        .bind(&id)
        .execute(pool)
        .await
        .unwrap();
    (id, token)
}

/// The vault epoch this server knows for `user_id`.
async fn known_epoch(pool: &sqlx::SqlitePool, user_id: &str) -> i64 {
    sqlx::query_scalar(r#"SELECT vault_epoch FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Whether the session `token` is still signed in.
async fn alive(server: &TestServer, token: &str) -> bool {
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(token.to_string()).await.json();
    !session.is_null()
}

/// A password change as the app sends it, from the old password's key to `new`'s.
fn new_password(old: &str, new: &str) -> Value {
    json!({ "oldAuthKey": key(old), "salt": athion::salt(9), "kdf": athion::issued_kdf(), "authKey": key(new) })
}

/// A closed port on this machine: Athion out of reach.
async fn nowhere() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

#[tokio::test]
async fn prelogin_gives_the_salt_and_parameters_for_any_login() {
    let (server, _, athion) = setup().await;
    for login in ["alice@test.com", " Alice ", "ALICE@TEST.COM"] {
        let (status, body) = post(&server, "prelogin", None, json!({ "login": login })).await;
        assert_eq!((status, body), (StatusCode::OK, json!({ "salt": athion::salt(5), "kdf": athion::issued_kdf() })), "{login}");
    }
    // A login Athion doesn't know gets an answer like any other.
    let (status, body) = post(&server, "prelogin", None, json!({ "login": "nobody@test.com" })).await;
    assert_eq!((status, body["kdf"].clone()), (StatusCode::OK, athion::issued_kdf()));
    assert_eq!(body["salt"].as_str().unwrap().len(), 22);
    // Athion was asked for the login, normalized (trimmed and lowercased), and nothing else.
    assert_eq!(athion.requests()[1], ("prelogin".to_string(), json!({ "login": "alice" })));

    // What isn't a login never reaches Athion.
    let asked = athion.requests().len();
    for login in [json!(""), json!("   "), json!("a".repeat(321)), json!(42), Value::Null] {
        assert_eq!(post(&server, "prelogin", None, json!({ "login": login })).await.0, StatusCode::BAD_REQUEST, "{login}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// A server that served weak Argon2 parameters would make the authKey it gets cheap to guess
/// from; huge ones stall the app. Only parameters every client takes are passed on.
#[tokio::test]
async fn prelogin_passes_on_only_parameters_every_client_takes() {
    let (server, _, athion) = setup().await;
    for kdf in [
        json!({ "alg": "argon2id", "m": 8192, "t": 3, "p": 1 }),
        json!({ "alg": "argon2id", "m": 131_072, "t": 2, "p": 1 }),
        json!({ "alg": "argon2id", "m": 2_097_152, "t": 3, "p": 1 }),
        json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1, "secret": "x" }),
        json!({ "alg": "scrypt", "m": 131_072, "t": 3, "p": 1 }),
    ] {
        athion.answer_with(Some((StatusCode::OK, json!({ "salt": athion::salt(1), "kdf": kdf }))));
        let (status, body) = post(&server, "prelogin", None, json!({ "login": "alice" })).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{kdf}");
        assert!(body.get("kdf").is_none());
    }
    athion.answer_with(Some((StatusCode::OK, json!({ "salt": "too-short", "kdf": athion::issued_kdf() }))));
    assert_eq!(post(&server, "prelogin", None, json!({ "login": "alice" })).await.0, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn prelogins_are_limited_per_address() {
    let (server, _, athion) = setup().await;
    let ask = |from: &'static str| {
        server
            .post("/api/auth/password/prelogin")
            .add_header("x-forwarded-for", from)
            .json(&json!({ "login": "alice" }))
    };
    // 20 a minute (password.rs, PRELOGINS_PER_MINUTE).
    for _ in 0..20 {
        ask("198.51.100.1").await.assert_status_ok();
    }
    let held = ask("198.51.100.1").await;
    held.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(held.json::<Value>()["reason"], "busy");
    ask("198.51.100.2").await.assert_status_ok();
    assert_eq!(athion.asked("prelogin"), 21);
}

#[tokio::test]
async fn the_password_signs_in_and_hands_back_the_vault() {
    let (server, pool, athion) = setup().await;
    let response = server
        .post("/api/auth/password/login")
        .json(&sign_in("  Alice@Test.com ", &key("alice")))
        .await;
    response.assert_status_ok();
    let cookie = response.header("set-cookie");
    let body: Value = response.json();
    let token = body["token"].as_str().unwrap();
    assert!(cookie.to_str().unwrap().starts_with(&format!("better-auth.session_token={token};")));
    assert_eq!(body["user"]["email"], "alice@test.com");
    assert_eq!(body["user"]["username"], "alice-display");
    assert_eq!(body["vault"], json!({ "dmVault": athion::dm_vault(1), "epoch": 2 }));
    // Athion got the login (normalized) and the authKey, nothing else.
    assert_eq!(athion.requests(), [("login".to_string(), sign_in("alice@test.com", &key("alice")))]);

    // The session works, as any sign-in's, and the account signs in through Athion.
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(token).await.json();
    assert_eq!(session["user"]["email"], "alice@test.com");
    let linked: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "account" WHERE userId = ? AND providerId = 'athion'"#)
        .bind(body["user"]["id"].as_str().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(linked, 1);

    // By username too: the same account, a new session.
    let (status, again) = post(&server, "login", None, sign_in("ALICE", &key("alice"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["user"]["id"], body["user"]["id"]);
    assert_ne!(again["token"], body["token"]);
    // An account without a vault yet: none.
    let (status, bob) = post(&server, "login", None, sign_in("bob", &key("bob"))).await;
    assert_eq!((status, bob["vault"].clone()), (StatusCode::OK, json!({ "dmVault": null, "epoch": 0 })));
}

#[tokio::test]
async fn a_wrong_password_or_an_account_to_upgrade_signs_nobody_in() {
    let mut carol = Account::new("carol");
    carol.auth_key = None;
    let (server, pool, athion) = setup_with(vec![alice(), carol], common::test_config()).await;
    let upgrade = "This account moves to Athion's new sign-in with its password";
    for (login, auth_key, status, reason, message) in [
        ("alice", key("mallory"), StatusCode::UNAUTHORIZED, "invalid", "Wrong email, username or password"),
        ("carol", key("carol"), StatusCode::CONFLICT, "upgrade", upgrade),
        ("nobody", key("nobody"), StatusCode::CONFLICT, "upgrade", upgrade),
    ] {
        let response = server.post("/api/auth/password/login").json(&sign_in(login, &auth_key)).await;
        assert_eq!(response.status_code(), status, "{login}");
        assert!(response.maybe_header("set-cookie").is_none(), "{login}");
        let body: Value = response.json();
        assert_eq!((body["reason"].as_str(), body["error"].as_str()), (Some(reason), Some(message)), "{login}");
        assert!(body.get("token").is_none() && body.get("vault").is_none());
    }
    // Athion's own limits.
    athion.answer_with(Some((StatusCode::TOO_MANY_REQUESTS, json!({ "error": "Slow down", "reason": "busy" }))));
    let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    // An answer that names nobody, or a vault that isn't one: no session.
    for answer in [
        json!({ "vault": { "dmVault": null, "epoch": 0 } }),
        json!({ "member": { "id": "x", "email": " ", "displayName": "X", "username": "x" }, "vault": { "dmVault": null, "epoch": 0 } }),
        json!({ "member": { "id": "x", "email": "alice@test.com", "displayName": "A", "username": "a" }, "vault": { "dmVault": "junk", "epoch": 0 } }),
        json!({ "member": { "id": "x", "email": "alice@test.com", "displayName": "A", "username": "a" }, "vault": { "dmVault": null } }),
    ] {
        athion.answer_with(Some((StatusCode::OK, answer.clone())));
        let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{answer}");
        assert!(body.get("token").is_none());
    }
    let users: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "user""#).fetch_one(&pool).await.unwrap();
    assert_eq!(users, 0);
}

#[tokio::test]
async fn what_isnt_a_login_and_an_auth_key_never_reaches_athion() {
    let (server, _, athion) = setup().await;
    let right = key("alice");
    for body in [
        sign_in("alice", &right[..42]),
        sign_in("alice", &format!("{right}A")),
        sign_in("alice", &format!("{}=", &right[..42])),
        sign_in("alice", &format!("{}+", &right[..42])),
        json!({ "login": "alice", "authKey": 42 }),
        json!({ "login": "alice" }),
        json!({ "authKey": right }),
        sign_in("", &right),
        sign_in(&"a".repeat(321), &right),
    ] {
        assert_eq!(post(&server, "login", None, body.clone()).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    assert!(athion.requests().is_empty());
}

#[tokio::test]
async fn sign_ins_are_limited_per_address_and_per_login() {
    let (server, _, athion) = setup().await;
    let try_from = |from: &'static str, login: &'static str, auth_key: String| {
        server
            .post("/api/auth/password/login")
            .add_header("x-forwarded-for", from)
            .json(&sign_in(login, &auth_key))
    };
    // Ten wrong tries at Alice from one address (password.rs, SIGN_INS_PER_ADDRESS and
    // WRONG_PASSWORDS_PER_LOGIN in 15 minutes): then even her right password waits there.
    for _ in 0..10 {
        try_from("198.51.100.1", "alice", key("guess")).await.assert_status(StatusCode::UNAUTHORIZED);
    }
    let held = try_from("198.51.100.1", "alice", key("alice")).await;
    held.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(held.json::<Value>()["reason"], "busy");
    // That address can't try another login either.
    try_from("198.51.100.1", "bob", key("bob")).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // Her login's wrong passwords never refuse a sign-in by themselves: from anywhere else her
    // right password (however written) goes through; Bob's too.
    try_from("198.51.100.2", " ALICE ", key("alice")).await.assert_status_ok();
    try_from("198.51.100.2", "bob", key("bob")).await.assert_status_ok();
    assert_eq!(athion.asked("login"), 12);
}

#[tokio::test]
async fn the_password_needs_the_app_secret_athion_takes() {
    // Without the secret: 503, and Athion isn't asked.
    let no_secret = Config { athion_app_secret: None, ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice()], no_secret).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    assert_eq!(post(&server, "prelogin", None, json!({ "login": "alice" })).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(post(&server, "login", None, sign_in("alice", &key("alice"))).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("setup", 1) })).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.get("grant").is_none());
    assert!(athion.requests().is_empty());

    // A secret Athion doesn't take: 502, no session and no grant.
    let wrong = Config { athion_app_secret: Some("not-the-secret-0123456789abcdef0123".into()), ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice()], wrong).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("token").is_none());
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("setup", 1) })).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("grant").is_none());
    assert!(athion.requests().is_empty());

    // Athion out of reach, or failing: 502.
    let away = Config { athion_url: nowhere().await, ..common::test_config() };
    let server = common::serve(common::setup_test_db().await, away);
    assert_eq!(post(&server, "login", None, sign_in("alice", &key("alice"))).await.0, StatusCode::BAD_GATEWAY);
    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    athion.answer_with(Some((StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Internal server error" }))));
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("setup", 1) })).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("grant").is_none());
}

#[tokio::test]
async fn confirming_gives_the_vault_and_with_a_key_change_its_grant() {
    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    // On a computer already signed in: the vault, from Alice's account (by the session's email).
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice") })).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "vault": { "dmVault": athion::dm_vault(1), "epoch": 2 } })));
    let asked = json!({ "email": "alice@test.com", "authKey": key("alice"), "session": athion::session_id(&token) });
    assert_eq!(athion.requests(), [("confirm".to_string(), asked.clone())]);

    // With the key change it is for: a grant besides. The change never goes to Athion.
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("start-over", 1) })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["vault"]["dmVault"], athion::dm_vault(1));
    assert_eq!(body["grant"].as_str().map(str::len), Some(64));
    // The first one proved the password: the session says so from then on.
    let mut proven = asked.clone();
    proven["proven"] = json!(true);
    assert_eq!(athion.requests()[1].1, proven);

    // The wrong password: nothing.
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("guess"), "binding": binding("start-over", 1) })).await;
    assert_eq!((status, body["reason"].clone(), body["error"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid"), json!("Wrong password")));
    assert!(body.get("grant").is_none() && body.get("vault").is_none());
    // Athion's limits: nothing either.
    athion.answer_with(Some((StatusCode::TOO_MANY_REQUESTS, json!({ "reason": "busy" }))));
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("start-over", 1) })).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    assert!(body.get("grant").is_none());
    // A vault in Athion's answer that isn't one: 502, and no grant.
    athion.answer_with(Some((StatusCode::OK, json!({ "vault": { "dmVault": "v1.x.y", "epoch": 2 } }))));
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("start-over", 1) })).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("grant").is_none());
}

#[tokio::test]
async fn a_key_change_that_isnt_one_is_refused_before_athion() {
    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let key_id = common::key_id(&common::public_key(1));
    for change in [
        json!({ "action": "remove", "keyId": key_id }),
        json!({ "action": "start-over", "deviceId": "laptop-000000000", "keyId": key_id }),
        json!({ "action": "remove", "deviceId": "bad id", "keyId": key_id }),
        json!({ "action": "setup", "keyId": "short" }),
        json!({ "action": "explode", "keyId": key_id }),
        json!({}),
        json!("start-over"),
    ] {
        let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": change })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{change}");
        assert!(body.get("grant").is_none());
    }
    for auth_key in [json!(&key("alice")[..42]), Value::Null, json!(7)] {
        assert_eq!(post(&server, "confirm", Some(&token), json!({ "authKey": auth_key })).await.0, StatusCode::BAD_REQUEST);
    }
    assert!(athion.requests().is_empty());
}

fn backup(expected: i64, key: u64) -> Value {
    common::as_computer(json!({
        "expectedVersion": expected, "publicKey": common::public_key(key), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": format!("ring-{key}"), "pastPublicKeys": [],
    }))
}

async fn put(server: &TestServer, token: &str, body: &Value, grant: &str) -> StatusCode {
    common::bind(server, token, body).await;
    server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(token.to_string())
        .add_header("x-flux-reauth", grant.to_string())
        .json(body)
        .await
        .status_code()
}

/// Alice's grant from a confirmation with her password for the key backup write `body`.
async fn grant(server: &TestServer, token: &str, body: &Value) -> String {
    let (status, answer) =
        post(server, "confirm", Some(token), json!({ "authKey": key("alice"), "binding": common::binding_for(body) })).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer["grant"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn a_confirmations_grant_is_taken_by_the_key_backup_for_its_change_only() {
    let (server, pool, _athion) = setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let first = backup(0, 1);
    // Setting up with key 2 is another change than setting up with key 1.
    let for_key_2 = grant(&server, &token, &backup(0, 2)).await;
    assert_eq!(put(&server, &token, &first, &for_key_2).await, StatusCode::FORBIDDEN);
    // Another session of Alice's can't use her session's grant.
    let grant_1 = grant(&server, &token, &first).await;
    let other_session = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    assert_eq!(put(&server, &other_session, &first, &grant_1).await, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &token, &first, &grant_1).await, StatusCode::OK);

    // Used up: it allows nothing more, not even what it allowed.
    let mut start_over = backup(1, 3);
    start_over["signOutOthers"] = json!(true);
    assert_eq!(put(&server, &token, &start_over, &grant_1).await, StatusCode::FORBIDDEN);
    let mut remove = backup(1, 3);
    remove["removeDevices"] = json!(["laptop-000000000"]);
    let removal = grant(&server, &token, &remove).await;
    assert_eq!(put(&server, &token, &start_over, &removal).await, StatusCode::FORBIDDEN);
    let start_over_grant = grant(&server, &token, &start_over).await;
    assert_eq!(put(&server, &token, &start_over, &start_over_grant).await, StatusCode::OK);
}

/// Every check of the password from a session counts against the confirmation budgets
/// (sso::approval_start_allowed), whatever Athion says of it; past them it waits, and Athion
/// isn't asked.
#[tokio::test]
async fn every_check_of_the_password_counts_against_the_budgets() {
    let config = Config { approval_starts_per_minute: 4, ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice(), Account::new("bob")], config).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let confirm = |auth_key: String, change: Value| post(&server, "confirm", Some(&token), json!({ "authKey": auth_key, "binding": change }));
    assert_eq!(confirm(key("guess"), binding("setup", 1)).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(confirm(key("alice"), Value::Null).await.0, StatusCode::OK);
    let vault = json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(5), "epoch": 2 });
    assert_eq!(post(&server, "vault", Some(&token), vault.clone()).await.0, StatusCode::CONFLICT);
    let (status, body) = confirm(key("alice"), binding("setup", 1)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["grant"].is_string());

    // The fifth in the minute waits, the right password too, and Athion isn't asked.
    let (status, body) = confirm(key("alice"), binding("setup", 1)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    assert!(body.get("grant").is_none());
    assert_eq!(post(&server, "vault", Some(&token), vault).await.0, StatusCode::TOO_MANY_REQUESTS);
    let replace = json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(6), "current": athion::dm_vault(1) });
    assert_eq!(post(&server, "vault-replace", Some(&token), replace).await.0, StatusCode::TOO_MANY_REQUESTS);
    let change = new_password("alice", "alice-2");
    assert_eq!(post(&server, "change", Some(&token), change).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(athion.requests().len(), 4);

    // Another user isn't held back.
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let (status, _) = post(&server, "confirm", Some(&bob), json!({ "authKey": key("bob"), "binding": binding("setup", 2) })).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn the_first_vault_is_kept_and_only_the_first() {
    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "bob").await;
    let keep = |vault: u8, epoch: u64| json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(vault), "epoch": epoch });
    // A reset by email since the app looked: refused, nothing kept.
    athion.update("bob@test.com", |bob| bob.epoch = 1);
    let (status, body) = post(&server, "vault", Some(&token), keep(7, 0)).await;
    assert_eq!((status, body["reason"].clone(), body["epoch"].clone()), (StatusCode::CONFLICT, json!("epoch"), json!(1)));
    assert_eq!(athion.account("bob@test.com").dm_vault, None);

    let (status, body) = post(&server, "vault", Some(&token), keep(7, 1)).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "epoch": 1 })));
    assert_eq!(athion.account("bob@test.com").dm_vault, Some(athion::dm_vault(7)));
    let last = athion.requests().last().cloned().unwrap();
    // The 409 before took the key: the session proved the password.
    let sent = json!({
        "email": "bob@test.com", "authKey": key("bob"), "dmVault": athion::dm_vault(7), "epoch": 1,
        "session": athion::session_id(&token), "proven": true,
    });
    assert_eq!(last, ("vault".to_string(), sent));

    // Another computer's, after: refused; the app takes the one there with confirm.
    let (status, body) = post(&server, "vault", Some(&token), keep(8, 1)).await;
    assert_eq!((status, body["reason"].clone(), body["epoch"].clone()), (StatusCode::CONFLICT, json!("exists"), json!(1)));
    let (_, confirmed) = post(&server, "confirm", Some(&token), json!({ "authKey": key("bob") })).await;
    assert_eq!(confirmed["vault"], json!({ "dmVault": athion::dm_vault(7), "epoch": 1 }));

    // The wrong password.
    let (status, body) = post(&server, "vault", Some(&token), json!({ "authKey": key("guess"), "dmVault": athion::dm_vault(9), "epoch": 1 })).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));
    // What isn't a vault or an epoch never reaches Athion.
    let asked = athion.requests().len();
    for bad in [
        json!({ "authKey": key("bob"), "dmVault": "v1.short.sealed", "epoch": 1 }),
        json!({ "authKey": key("bob"), "dmVault": format!("{}x", athion::dm_vault(9)), "epoch": 1 }),
        json!({ "authKey": key("bob"), "dmVault": null, "epoch": 1 }),
        json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(9), "epoch": -1 }),
        json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(9), "epoch": "1" }),
        json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(9) }),
    ] {
        assert_eq!(post(&server, "vault", Some(&token), bad.clone()).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// A password change from Flux: Athion sets Flux's verifier from the new key and clears
/// athion.me's (set again from an emailed link at the next sign-in there), drops the vault and
/// raises the epoch. The caller's session goes on; every other one of the user's ends.
#[tokio::test]
async fn a_password_change_drops_the_vault_and_ends_the_other_sessions() {
    let (server, pool, athion) = setup().await;
    let (alice_id, token) = signed_in_at(&pool, "alice", 2).await;
    let other = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (status, body) = post(&server, "change", Some(&token), new_password("guess", "alice-new")).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));
    assert!(alive(&server, &other).await);

    let (status, body) = post(&server, "change", Some(&token), new_password("alice", "alice-new")).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "epoch": 3 })));
    let mut sent = new_password("alice", "alice-new");
    sent["email"] = json!("alice@test.com");
    sent["session"] = json!(athion::session_id(&token));
    assert_eq!(athion.requests().last().cloned().unwrap(), ("password".to_string(), sent));
    let changed = athion.account("alice@test.com");
    assert_eq!(
        (changed.auth_key, changed.web_key_hash, changed.dm_vault, changed.epoch),
        (Some(key("alice-new")), None, None, 3)
    );
    assert!(alive(&server, &token).await);
    assert!(!alive(&server, &other).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 3);
    // Its vault status is the new one, and ends nothing.
    assert_eq!(vault_status(&server, Some(&token)).await, (StatusCode::OK, json!({ "epoch": 3, "vault": false })));
    // The new password signs in; the old one doesn't.
    let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice-new"))).await;
    assert_eq!((status, body["vault"].clone()), (StatusCode::OK, json!({ "dmVault": null, "epoch": 3 })));
    assert_eq!(post(&server, "login", None, sign_in("alice", &key("alice"))).await.0, StatusCode::UNAUTHORIZED);
    assert!(alive(&server, &token).await);

    // What isn't a salt, Argon2id parameters every client takes, or a key never reaches Athion;
    // nor athion.me's key hash, which a password set in Flux can't set.
    let asked = athion.requests().len();
    let valid = new_password("alice-new", "alice-3");
    for (field, bad) in [
        ("salt", json!("short")),
        ("salt", json!(format!("{}/", &athion::salt(1)[..21]))),
        ("kdf", json!({ "alg": "argon2id", "m": 8192, "t": 3, "p": 1 })),
        ("kdf", json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1, "secret": 1 })),
        ("kdf", Value::Null),
        ("webKeyHash", json!(athion::web_key_hash("alice-3"))),
        ("webKeyHash", json!("anything")),
        ("oldAuthKey", Value::Null),
        ("authKey", json!(&key("x")[..40])),
    ] {
        let mut body = valid.clone();
        body[field] = bad.clone();
        assert_eq!(post(&server, "change", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{field}: {bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// Whether `ws` was closed by the server within a second.
async fn closed(ws: &mut WsStream) -> bool {
    loop {
        match tokio::time::timeout(Duration::from_secs(1), ws.next()).await {
            Err(_) => return false,
            Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => return true,
            Ok(Some(Ok(_))) => {}
        }
    }
}

/// The other sessions end, and their connections close, even when the change's epoch is already
/// known here (it raced in from elsewhere): it is the change that ends them, not only the epoch.
#[tokio::test]
async fn a_password_change_closes_the_other_sessions_connections() {
    let athion = Athion::serve(vec![alice()]).await;
    let (base, pool) = start_server_with(Config { athion_url: athion.url.clone(), ..common::test_config() }).await;
    let (alice_id, token) = signed_in_at(&pool, "alice", 3).await;
    let other = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (mut mine, mut theirs) = (ws_connect(&base, &token).await, ws_connect(&base, &other).await);
    drain_messages(&mut mine).await;
    drain_messages(&mut theirs).await;
    let changed = reqwest::Client::new()
        .post(format!("{base}/api/auth/password/change"))
        .bearer_auth(&token)
        .json(&new_password("alice", "alice-new"))
        .send()
        .await
        .unwrap();
    assert_eq!(changed.status().as_u16(), 200);
    assert!(closed(&mut theirs).await, "the other session's connection is still open");
    assert!(!closed(&mut mine).await, "the changing session's connection was closed");
}

/// Riley joined with a setup code: no password yet, and Athion holds the commitment to the password
/// token Riley's app keeps (the SHA-256 of the credential, itself the SHA-256 of the token).
fn riley() -> Account {
    let mut riley = Account::new("riley");
    riley.auth_key = None;
    riley.web_key_hash = None;
    riley.password_token = Some(athion::commitment("the-token"));
    riley.no_password = true;
    riley
}

/// Choosing a first password with `credential`.
fn first_password(credential: &str) -> Value {
    json!({ "passwordToken": credential, "salt": athion::salt(4), "kdf": athion::issued_kdf(), "authKey": key("riley") })
}

#[tokio::test]
async fn a_setup_code_member_chooses_a_first_password_once() {
    let (server, pool, athion) = setup_with(vec![riley()], common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "riley").await;
    let credential = athion::credential("the-token");
    // A credential Athion doesn't take, and the commitment itself (what the redemption sent).
    for wrong in [athion::credential("another"), athion::commitment("the-token")] {
        let (status, body) = post(&server, "first", Some(&token), first_password(&wrong)).await;
        assert_eq!((status, body["reason"].clone()), (StatusCode::GONE, json!("invalid")));
    }

    let (status, body) = post(&server, "first", Some(&token), first_password(&credential)).await;
    assert_eq!((status, body), (StatusCode::OK, json!({})));
    // The credential goes as it is, with the session's own account.
    let mut sent = first_password(&credential);
    sent["email"] = json!("riley@test.com");
    assert_eq!(athion.requests().last().cloned().unwrap(), ("first-password".to_string(), sent));
    let chosen = athion.account("riley@test.com");
    // Flux's verifier only: athion.me's stays unset.
    assert_eq!((chosen.auth_key, chosen.web_key_hash), (Some(key("riley")), None));
    // Once: it is used up.
    let (status, body) = post(&server, "first", Some(&token), first_password(&credential)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::GONE, json!("invalid")));
    // And Riley signs in with it.
    assert_eq!(post(&server, "login", None, sign_in("riley", &key("riley"))).await.0, StatusCode::OK);
    // A member who has a password already (and a commitment still): 409.
    athion.update("riley@test.com", |riley| riley.password_token = Some(athion::commitment("the-token")));
    let (status, body) = post(&server, "first", Some(&token), first_password(&credential)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("has_password")));

    // What isn't a hex SHA-256, parameters no client takes, or athion.me's key hash, never reach
    // Athion.
    let asked = athion.requests().len();
    let mut weak = first_password(&credential);
    weak["kdf"] = json!({ "alg": "argon2id", "m": 1024, "t": 1, "p": 1 });
    let mut web_key = first_password(&credential);
    web_key["webKeyHash"] = json!(athion::web_key_hash("riley"));
    for bad in [first_password("the-token"), first_password(&credential.to_uppercase()), weak, web_key] {
        assert_eq!(post(&server, "first", Some(&token), bad.clone()).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// An account with no password at all says so in its vault status, so an app holding no password
/// token asks for a setup code (setup_code.rs, claim); one from before (to upgrade on athion.me)
/// doesn't, nor does any other. Choosing the first password ends it at once, kept answer or not.
#[tokio::test]
async fn the_vault_status_says_when_the_account_has_no_password() {
    let mut carol = Account::new("carol");
    carol.auth_key = None;
    let (server, pool, athion) = setup_with(vec![riley(), carol, Account::new("bob")], common::test_config()).await;
    let (_, riley) = common::create_test_user(&pool, "riley").await;
    let (_, carol) = common::create_test_user(&pool, "carol").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let (_, dana) = common::create_test_user(&pool, "dana").await;
    assert_eq!(vault_status(&server, Some(&riley)).await, (StatusCode::OK, json!({ "epoch": 0, "vault": false, "noPassword": true })));
    for (who, token) in [("carol", &carol), ("bob", &bob), ("dana, whom Athion doesn't know", &dana)] {
        assert_eq!(vault_status(&server, Some(token)).await, (StatusCode::OK, json!({ "epoch": 0, "vault": false })), "{who}");
    }
    let (status, _) = post(&server, "first", Some(&riley), first_password(&athion::credential("the-token"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(vault_status(&server, Some(&riley)).await, (StatusCode::OK, json!({ "epoch": 0, "vault": false })));
    assert_eq!(athion.asked("vault-status"), 5, "the kept answer from before the password was forgotten");
}

/// A session asks about its password token only so often (setup_code.rs, ASKS_PER_MINUTE: 10 a
/// minute), whether it checks it or uses it.
#[tokio::test]
async fn a_session_uses_its_password_token_only_so_often() {
    let (server, pool, athion) = setup_with(vec![riley()], common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "riley").await;
    let guess = first_password(&athion::credential("guess"));
    for _ in 0..10 {
        assert_eq!(post(&server, "first", Some(&token), guess.clone()).await.0, StatusCode::GONE);
    }
    let (status, body) = post(&server, "first", Some(&token), guess).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    let check = server
        .post("/api/auth/setup-code/password")
        .authorization_bearer(token.clone())
        .json(&json!({ "passwordToken": athion::commitment("the-token") }))
        .await;
    check.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(athion.asked("first-password"), 10);
}

#[tokio::test]
async fn confirming_keeping_a_vault_changing_and_choosing_need_a_session() {
    let (server, _, athion) = setup().await;
    for (route, body) in [
        ("confirm", json!({ "authKey": key("alice"), "binding": binding("setup", 1) })),
        ("vault", json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(2), "epoch": 0 })),
        ("vault-replace", json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(2), "current": athion::dm_vault(1) })),
        ("change", new_password("alice", "x")),
        ("first", first_password(&athion::credential("t"))),
    ] {
        let (status, answer) = post(&server, route, None, body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{route}");
        assert!(answer.get("grant").is_none() && answer.get("vault").is_none());
        let (status, _) = post(&server, route, Some("not-a-session"), json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{route}");
    }
    assert!(athion.requests().is_empty());
}

/// An app that sends the password itself by mistake (or an old one) gets its answer as ever, and
/// the password goes no further than this server: each route builds what it sends Athion from the
/// fields it checked. The fake Athion fails the test on any `password` field, or the password's
/// text, in anything it gets.
#[tokio::test]
async fn a_password_an_app_sends_never_reaches_athion() {
    let (server, pool, athion) = setup_with(vec![alice(), Account::new("bob"), riley()], common::test_config()).await;
    let careless = |mut body: Value| {
        body["password"] = json!(PASSWORD);
        body["oldPassword"] = json!(PASSWORD);
        body["newPassword"] = json!(PASSWORD);
        body["kdf"]["password"] = json!(PASSWORD);
        body
    };
    let mut change = binding("setup", 1);
    change["password"] = json!(PASSWORD);

    assert_eq!(post(&server, "prelogin", None, careless(json!({ "login": "alice" }))).await.0, StatusCode::OK);
    let (status, alice) = post(&server, "login", None, careless(sign_in("alice", &key("alice")))).await;
    assert_eq!(status, StatusCode::OK);
    let alice = alice["token"].as_str().unwrap().to_string();
    let (status, body) = post(&server, "confirm", Some(&alice), careless(json!({ "authKey": key("alice"), "binding": change }))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["grant"].is_string());
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let keep = json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(2), "epoch": 0 });
    assert_eq!(post(&server, "vault", Some(&bob), careless(keep)).await.0, StatusCode::OK);
    let replace = json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(6), "current": athion::dm_vault(1) });
    assert_eq!(post(&server, "vault-replace", Some(&alice), careless(replace)).await.0, StatusCode::OK);
    // The kdf with a password field in it isn't a kdf: refused, and sent nowhere.
    let change = new_password("alice", "alice-new");
    assert_eq!(post(&server, "change", Some(&alice), careless(change.clone())).await.0, StatusCode::BAD_REQUEST);
    let mut change = change;
    change["password"] = json!(PASSWORD);
    change["newPassword"] = json!(PASSWORD);
    change["dmVault"] = json!(athion::dm_vault(3));
    assert_eq!(post(&server, "change", Some(&alice), change).await.0, StatusCode::OK);
    let (_, riley) = common::create_test_user(&pool, "riley").await;
    let mut first = first_password(&athion::credential("the-token"));
    first["password"] = json!(PASSWORD);
    assert_eq!(post(&server, "first", Some(&riley), first).await.0, StatusCode::OK);

    athion.assert_no_password();
    // Each route sent exactly the fields it is for.
    let sent: Vec<(String, Vec<String>)> = athion
        .requests()
        .into_iter()
        .map(|(route, body)| {
            let mut names: Vec<String> = body.as_object().unwrap().keys().cloned().collect();
            names.sort();
            (route, names)
        })
        .collect();
    let fields = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
    assert_eq!(
        sent,
        [
            ("prelogin".to_string(), fields(&["login"])),
            ("login".to_string(), fields(&["authKey", "login"])),
            ("confirm".to_string(), fields(&["authKey", "email", "proven", "session"])),
            ("vault".to_string(), fields(&["authKey", "dmVault", "email", "epoch", "session"])),
            ("vault-replace".to_string(), fields(&["authKey", "current", "dmVault", "email", "proven", "session"])),
            ("password".to_string(), fields(&["authKey", "email", "kdf", "oldAuthKey", "proven", "salt", "session"])),
            ("first-password".to_string(), fields(&["authKey", "email", "kdf", "passwordToken", "salt"])),
        ]
    );

    // And the fake does catch one: a request with a password, straight to it.
    let leaked = reqwest::Client::new()
        .post(format!("{}/api/auth/flux/confirm", athion.url))
        .bearer_auth(common::ATHION_APP_SECRET)
        .json(&json!({ "email": "bob@test.com", "authKey": key("bob"), "session": athion::session_id("s"), "vault": { "oldPassword": "x" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(leaked.status().as_u16(), 200);
    assert_eq!(athion.take_leaks(), ["confirm.vault.oldPassword"]);
}

/// GET /api/auth/password/vault-status as `token`'s session, if given: the status and the answer.
async fn vault_status(server: &TestServer, token: Option<&str>) -> (StatusCode, Value) {
    let mut request = server.get("/api/auth/password/vault-status");
    if let Some(token) = token {
        request = request.authorization_bearer(token.to_string());
    }
    let response = request.await;
    (response.status_code(), serde_json::from_str(&response.text()).unwrap_or(Value::Null))
}

#[tokio::test]
async fn the_vault_status_is_the_sessions_own_accounts() {
    let (server, pool, athion) = setup().await;
    let (_, alice) = signed_in_at(&pool, "alice", 2).await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(vault_status(&server, Some(&alice)).await, (StatusCode::OK, json!({ "epoch": 2, "vault": true })));
    // What the request names is never read: it is always the session's account.
    let res = server
        .get("/api/auth/password/vault-status?email=alice@test.com")
        .authorization_bearer(bob.clone())
        .add_header("x-forwarded-for", "198.51.100.7")
        .await;
    assert_eq!((res.status_code(), res.json::<Value>()), (StatusCode::OK, json!({ "epoch": 0, "vault": false })));
    assert_eq!(
        athion.requests(),
        [
            ("vault-status".to_string(), json!({ "email": "alice@test.com" })),
            ("vault-status".to_string(), json!({ "email": "bob@test.com", "clientAddress": "198.51.100.7" })),
        ]
    );
}

/// A reset by email (or a password change on athion.me) raises the epoch and drops the vault at
/// Athion. Within the time an answer is kept the app hears the kept one; after it, Athion's new
/// one, which proves nothing: every session of the user ends, the asking one too (401
/// `password_changed`). Each user's answer is their own.
#[tokio::test]
async fn a_newer_epoch_in_the_vault_status_ends_every_session() {
    let config = Config { vault_status_fresh: Duration::from_millis(300), ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice(), Account::new("bob")], config).await;
    let (alice_id, alice) = signed_in_at(&pool, "alice", 2).await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(vault_status(&server, Some(&alice)).await.1, json!({ "epoch": 2, "vault": true }));
    athion.reset_by_email("alice@test.com", "alice-reset");
    assert_eq!(vault_status(&server, Some(&alice)).await.1, json!({ "epoch": 2, "vault": true }));
    assert_eq!(vault_status(&server, Some(&bob)).await.1, json!({ "epoch": 0, "vault": false }));
    assert_eq!(athion.asked("vault-status"), 2);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let (status, body) = vault_status(&server, Some(&alice)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("password_changed")));
    assert!(!alive(&server, &alice).await && !alive(&server, &laptop).await);
    assert!(alive(&server, &bob).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 3);
    assert_eq!(athion.asked("vault-status"), 3);
}

/// A kept answer (or Athion's) older than the epoch known here lowers nothing: the app hears the
/// newer epoch, and no session ends.
#[tokio::test]
async fn an_old_vault_status_never_lowers_the_epoch() {
    let (server, pool, athion) = setup().await;
    let (alice_id, token) = signed_in_at(&pool, "alice", 2).await;
    assert_eq!(vault_status(&server, Some(&token)).await, (StatusCode::OK, json!({ "epoch": 2, "vault": true })));
    // The server learned epoch 5 meanwhile; Athion's answer, kept or asked again, still says 2.
    sqlx::query(r#"UPDATE "user" SET vault_epoch = 5 WHERE id = ?"#).bind(&alice_id).execute(&pool).await.unwrap();
    assert_eq!(vault_status(&server, Some(&token)).await, (StatusCode::OK, json!({ "epoch": 5, "vault": true })));
    // The kept answer was older than the epoch known: Athion was asked again.
    assert_eq!(athion.asked("vault-status"), 2);
    assert_eq!(known_epoch(&pool, &alice_id).await, 5);
    assert!(alive(&server, &token).await);
    // Nor does a confirmation whose answer names epoch 2.
    assert_eq!(post(&server, "confirm", Some(&token), json!({ "authKey": key("alice") })).await.0, StatusCode::OK);
    assert_eq!(known_epoch(&pool, &alice_id).await, 5);
    assert!(alive(&server, &token).await);
}

/// A vault kept through this server shows at once, kept answer or not.
#[tokio::test]
async fn a_vault_kept_here_shows_in_the_status_at_once() {
    let (server, pool, athion) = setup().await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(vault_status(&server, Some(&bob)).await.1, json!({ "epoch": 0, "vault": false }));
    let keep = json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(4), "epoch": 0 });
    assert_eq!(post(&server, "vault", Some(&bob), keep).await.0, StatusCode::OK);
    assert_eq!(vault_status(&server, Some(&bob)).await.1, json!({ "epoch": 0, "vault": true }));
    assert_eq!(athion.asked("vault-status"), 2);
}

#[tokio::test]
async fn the_vault_status_needs_a_session() {
    let (server, pool, athion) = setup().await;
    assert_eq!(vault_status(&server, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(vault_status(&server, Some("not-a-session")).await.0, StatusCode::UNAUTHORIZED);
    assert!(athion.requests().is_empty());
    // Carol has a Flux account Athion doesn't know: no vault, at epoch 0, kept as any answer is.
    let (_, carol) = common::create_test_user(&pool, "carol").await;
    for _ in 0..2 {
        assert_eq!(vault_status(&server, Some(&carol)).await, (StatusCode::OK, json!({ "epoch": 0, "vault": false })));
    }
    assert_eq!(athion.asked("vault-status"), 1);
}

#[tokio::test]
async fn the_vault_status_needs_the_app_secret_and_an_answer_as_agreed() {
    let no_secret = Config { athion_app_secret: None, ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice()], no_secret).await;
    let (_, token) = signed_in_at(&pool, "alice", 2).await;
    assert_eq!(vault_status(&server, Some(&token)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(athion.requests().is_empty());

    let wrong = Config { athion_app_secret: Some("not-the-secret-0123456789abcdef0123".into()), ..common::test_config() };
    let (server, pool, _athion) = setup_with(vec![alice()], wrong).await;
    let (_, token) = signed_in_at(&pool, "alice", 2).await;
    assert_eq!(vault_status(&server, Some(&token)).await.0, StatusCode::BAD_GATEWAY);

    let (server, pool, athion) = setup().await;
    let (_, token) = signed_in_at(&pool, "alice", 2).await;
    for (status, answer) in [
        (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Internal server error" })),
        (StatusCode::OK, json!({ "epoch": -1, "vault": true })),
        (StatusCode::OK, json!({ "epoch": 1.5, "vault": true })),
        (StatusCode::OK, json!({ "epoch": "1", "vault": true })),
        (StatusCode::OK, json!({ "epoch": 1, "vault": "yes" })),
        (StatusCode::OK, json!({ "epoch": 1, "vault": null })),
        (StatusCode::OK, json!({ "vault": true })),
        (StatusCode::OK, json!({})),
    ] {
        athion.answer_with(Some((status, answer.clone())));
        let (got, body) = vault_status(&server, Some(&token)).await;
        assert_eq!(got, StatusCode::BAD_GATEWAY, "{answer}");
        assert!(body.get("epoch").is_none());
    }
    // None of those was kept: Athion's answer as agreed comes at once.
    athion.answer_with(None);
    assert_eq!(vault_status(&server, Some(&token)).await, (StatusCode::OK, json!({ "epoch": 2, "vault": true })));
}

/// A session asks VAULT_STATUSES_PER_MINUTE (30) a minute, answered from what is kept for 30
/// seconds; another session has its own. None of it is a check of the password: the confirmation
/// budget (here one a minute) is all there for a confirmation after.
#[tokio::test]
async fn a_session_asks_for_the_vault_status_only_so_often() {
    let config = Config { approval_starts_per_minute: 1, ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice()], config).await;
    let (user_id, token) = signed_in_at(&pool, "alice", 2).await;
    for _ in 0..30 {
        assert_eq!(vault_status(&server, Some(&token)).await.0, StatusCode::OK);
    }
    let (status, body) = vault_status(&server, Some(&token)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    assert_eq!(athion.asked("vault-status"), 1);
    let other = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    assert_eq!(vault_status(&server, Some(&other)).await.0, StatusCode::OK);
    assert_eq!(post(&server, "confirm", Some(&token), json!({ "authKey": key("alice") })).await.0, StatusCode::OK);
}

/// A key change replaces the vault through a compare-and-swap on the one it was made against; the
/// epoch stays. Every check names the session, and is counted as a confirmation.
#[tokio::test]
async fn a_key_change_replaces_the_vault_it_was_made_against() {
    let (server, pool, athion) = setup().await;
    let (_, token) = signed_in_at(&pool, "alice", 2).await;
    let replace = |vault: u8, current: u8| {
        json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(vault), "current": athion::dm_vault(current) })
    };
    // Against a vault Athion doesn't hold: 409 changed, with the epoch, and nothing replaced.
    let (status, body) = post(&server, "vault-replace", Some(&token), replace(2, 9)).await;
    assert_eq!((status, body["reason"].clone(), body["epoch"].clone()), (StatusCode::CONFLICT, json!("changed"), json!(2)));
    assert_eq!(athion.account("alice@test.com").dm_vault, Some(athion::dm_vault(1)));

    let (status, body) = post(&server, "vault-replace", Some(&token), replace(2, 1)).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "epoch": 2 })));
    let now = athion.account("alice@test.com");
    assert_eq!((now.dm_vault, now.epoch), (Some(athion::dm_vault(2)), 2));
    // The 409 before took the key: the session proved the password.
    let sent = json!({
        "email": "alice@test.com", "authKey": key("alice"), "dmVault": athion::dm_vault(2),
        "current": athion::dm_vault(1), "session": athion::session_id(&token), "proven": true,
    });
    assert_eq!(athion.requests().last().cloned().unwrap(), ("vault-replace".to_string(), sent));
    // The one it replaced is no longer current; the wrong password replaces nothing.
    assert_eq!(post(&server, "vault-replace", Some(&token), replace(3, 1)).await.1["reason"], "changed");
    let wrong = json!({ "authKey": key("guess"), "dmVault": athion::dm_vault(3), "current": athion::dm_vault(2) });
    let (status, body) = post(&server, "vault-replace", Some(&token), wrong).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));
    // An account with no vault: changed too (none is not the one it was made against).
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let bobs = json!({ "authKey": key("bob"), "dmVault": athion::dm_vault(4), "current": athion::dm_vault(5) });
    let (status, body) = post(&server, "vault-replace", Some(&bob), bobs).await;
    assert_eq!((status, body["reason"].clone(), body["epoch"].clone()), (StatusCode::CONFLICT, json!("changed"), json!(0)));
    // A 409 changed that doesn't say the epoch isn't as agreed: 502. Athion's other refusals pass.
    athion.answer_with(Some((StatusCode::CONFLICT, json!({ "reason": "changed" }))));
    assert_eq!(post(&server, "vault-replace", Some(&token), replace(3, 2)).await.0, StatusCode::BAD_GATEWAY);
    athion.answer_with(Some((StatusCode::CONFLICT, json!({ "reason": "upgrade" }))));
    assert_eq!(post(&server, "vault-replace", Some(&token), replace(3, 2)).await.1["reason"], "upgrade");
    athion.answer_with(None);

    // What isn't a vault or a key never reaches Athion.
    let asked = athion.requests().len();
    for (field, bad) in [
        ("dmVault", json!("v1.junk")),
        ("current", json!("v1.junk")),
        ("current", Value::Null),
        ("dmVault", Value::Null),
        ("authKey", json!(&key("x")[..42])),
    ] {
        let mut body = replace(3, 2);
        body[field] = bad.clone();
        assert_eq!(post(&server, "vault-replace", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{field}: {bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// Signing in at an epoch newer than the one known here ends every session from before it; the
/// new one starts after. At the same epoch, nothing ends.
#[tokio::test]
async fn a_sign_in_at_a_newer_epoch_ends_the_sessions_from_before() {
    let (server, pool, _athion) = setup().await;
    let (alice_id, old) = common::create_test_user(&pool, "alice").await;
    let older = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    assert_eq!(status, StatusCode::OK);
    let token = body["token"].as_str().unwrap().to_string();
    assert!(!alive(&server, &old).await && !alive(&server, &older).await);
    assert!(alive(&server, &token).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 2);
    let (_, again) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    assert!(alive(&server, &token).await && alive(&server, again["token"].as_str().unwrap()).await);
}

/// The password changed elsewhere (athion.me, a reset by email): the epoch went up. Confirming with
/// the old password proves nothing and ends nothing; with the new one, the confirming session goes
/// on and every other ends.
#[tokio::test]
async fn a_confirmation_at_a_newer_epoch_keeps_only_the_confirming_session() {
    let (server, pool, athion) = setup().await;
    let (alice_id, token) = signed_in_at(&pool, "alice", 2).await;
    let other = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    athion.reset_by_email("alice@test.com", "alice-reset");
    let (status, _) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice") })).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(alive(&server, &other).await);
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice-reset") })).await;
    assert_eq!((status, body["vault"].clone()), (StatusCode::OK, json!({ "dmVault": null, "epoch": 3 })));
    assert!(alive(&server, &token).await);
    assert!(!alive(&server, &other).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 3);
}

/// Athion's sign-in page and setup codes, as these tests need them: every code signs in as Alice.
fn sign_in_api() -> Router {
    Router::new()
        .route(
            "/api/auth/ide/poll",
            post_route(|| async { Json(json!({ "status": "complete", "token": "athion-token" })) }),
        )
        .route(
            "/api/auth/ide/me",
            get(|| async { Json(json!({ "email": "alice@test.com", "displayName": "Alice" })) }),
        )
        .route(
            "/api/auth/setup-code/redeem",
            post_route(|| async { Json(json!({ "email": "alice@test.com", "displayName": "Alice", "passwordToken": false })) }),
        )
}

/// A sign-in that doesn't use the password (Athion's page, a setup code) asks Athion for the
/// vault's epoch before the session starts: the sessions from before a newer one end, and the new
/// one isn't ended later for it. When Athion can't say, the sign-in goes on.
#[tokio::test]
async fn a_sign_in_without_the_password_takes_the_epoch_in_first() {
    let athion = Athion::serve_with(vec![alice()], sign_in_api()).await;
    let pool = common::setup_test_db().await;
    let server = common::serve(pool.clone(), Config { athion_url: athion.url.clone(), ..common::test_config() });
    let (alice_id, old) = common::create_test_user(&pool, "alice").await;
    let by_page = || async {
        let res = server.post("/api/auth/sso/poll").json(&json!({ "code": "c0de" })).await;
        assert_eq!(res.status_code(), StatusCode::OK);
        res.json::<Value>()["token"].as_str().unwrap().to_string()
    };
    let by_code = || async {
        let res = server
            .post("/api/auth/setup-code")
            .json(&json!({ "code": "482913057612", "passwordToken": athion::commitment("t") }))
            .await;
        assert_eq!(res.status_code(), StatusCode::OK);
        res.json::<Value>()["token"].as_str().unwrap().to_string()
    };

    let page = by_page().await;
    assert!(!alive(&server, &old).await && alive(&server, &page).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 2);
    assert_eq!(athion.requests(), [("vault-status".to_string(), json!({ "email": "alice@test.com" }))]);
    // Its own vault status ends nothing: the epoch came in before it started.
    assert_eq!(vault_status(&server, Some(&page)).await, (StatusCode::OK, json!({ "epoch": 2, "vault": true })));

    // A setup code at the same epoch ends nothing; after a reset, what came before.
    let code = by_code().await;
    assert!(alive(&server, &page).await && alive(&server, &code).await);
    athion.reset_by_email("alice@test.com", "alice-reset");
    let after = by_code().await;
    assert!(!alive(&server, &page).await && !alive(&server, &code).await && alive(&server, &after).await);
    assert_eq!(known_epoch(&pool, &alice_id).await, 3);

    // Athion can't say: the sign-in goes on, and ends nothing.
    athion.answer_with(Some((StatusCode::INTERNAL_SERVER_ERROR, json!({}))));
    let anyway = by_page().await;
    assert!(alive(&server, &after).await && alive(&server, &anyway).await);
}

/// A login is normalized as every client and Athion do it: trimmed of what JavaScript's trim
/// strips (U+FEFF and U+3000 among them), lowercased. That is what goes to Athion, and what its
/// tries are counted by.
#[tokio::test]
async fn a_login_is_trimmed_as_javascript_trims_and_lowercased() {
    let (server, _, athion) = setup().await;
    let typed = "\u{FEFF}\u{3000}Alice@Test.COM\u{3000}\u{FEFF}";
    let (status, body) = post(&server, "prelogin", None, json!({ "login": typed })).await;
    assert_eq!((status, body["salt"].clone()), (StatusCode::OK, json!(athion::salt(5))));
    assert_eq!(post(&server, "login", None, sign_in(typed, &key("alice"))).await.0, StatusCode::OK);
    assert_eq!(
        athion.requests(),
        [
            ("prelogin".to_string(), json!({ "login": "alice@test.com" })),
            ("login".to_string(), sign_in("alice@test.com", &key("alice"))),
        ]
    );
    // However it is written, one login's wrong passwords are counted together (10 in 15 minutes):
    // past them, an address that gave one is held off, whichever way it writes the login.
    for i in 0..10 {
        let written = if i % 2 == 0 { "alice@test.com" } else { typed };
        let res = server
            .post("/api/auth/password/login")
            .add_header("x-forwarded-for", format!("198.51.100.{i}"))
            .json(&sign_in(written, &key("guess")))
            .await;
        assert_eq!(res.status_code(), StatusCode::UNAUTHORIZED);
    }
    let res = server
        .post("/api/auth/password/login")
        .add_header("x-forwarded-for", "198.51.100.0")
        .json(&sign_in(typed, &key("alice")))
        .await;
    assert_eq!(res.status_code(), StatusCode::TOO_MANY_REQUESTS);
}

/// An IPv6 client counts by its /64, so walking through its addresses gets no more tries; an IPv4
/// one seen as IPv6 is the IPv4 one.
#[tokio::test]
async fn an_ipv6_address_counts_by_its_64() {
    let (server, _, _athion) = setup().await;
    let try_from = |from: String, login: String| {
        server.post("/api/auth/password/login").add_header("x-forwarded-for", from).json(&sign_in(&login, &key("guess")))
    };
    // Ten tries, each at another login (so no login's own count fills), from one /64.
    for i in 0..10 {
        let status = try_from(format!("2001:db8:1:2::{i:x}"), format!("nobody-{i}")).await.status_code();
        assert_eq!(status, StatusCode::CONFLICT);
    }
    assert_eq!(try_from("2001:db8:1:2:ffff::1".into(), "bob".into()).await.status_code(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(try_from("2001:db8:1:3::1".into(), "bob".into()).await.status_code(), StatusCode::UNAUTHORIZED);
    for i in 0..10 {
        try_from("198.51.100.1".into(), format!("someone-{i}")).await;
    }
    assert_eq!(try_from("::ffff:198.51.100.1".into(), "bob".into()).await.status_code(), StatusCode::TOO_MANY_REQUESTS);
}

/// Only wrong passwords count against a login (else anyone could lock a member out of signing in
/// from a few addresses): sign-ins that work don't, nor tries an address's limit held off, nor
/// ones Athion turns down for another reason (an account to upgrade). Ten wrong ones do.
#[tokio::test]
async fn only_wrong_passwords_count_against_a_login() {
    let (server, _, athion) = setup().await;
    let try_from = |from: String, login: &'static str, auth_key: String| {
        server
            .post("/api/auth/password/login")
            .add_header("x-forwarded-for", from)
            .json(&sign_in(login, &auth_key))
    };
    // Twelve sign-ins that work, each from its own address.
    for i in 0..12 {
        try_from(format!("198.51.100.{i}"), "alice", key("alice")).await.assert_status_ok();
    }
    // Twelve tries at a login Athion has no upgraded account for.
    for i in 0..12 {
        try_from(format!("198.51.101.{i}"), "nobody", key("nobody")).await.assert_status(StatusCode::CONFLICT);
    }
    // An address that used up its tries elsewhere: its tries at Alice are held off, uncounted.
    for i in 0..10 {
        try_from("203.0.113.1".into(), "nobody", key(&format!("n{i}"))).await.assert_status(StatusCode::CONFLICT);
    }
    for _ in 0..5 {
        try_from("203.0.113.1".into(), "alice", key("guess")).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    }
    // So Alice's login has all ten wrong passwords left, each from its own address; then an
    // address that gave one waits, even with the right password, and a fresh one is still asked.
    for i in 0..10 {
        try_from(format!("198.51.102.{i}"), "alice", key("guess")).await.assert_status(StatusCode::UNAUTHORIZED);
    }
    let held = try_from("198.51.102.0".into(), "alice", key("alice")).await;
    held.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(held.json::<Value>()["reason"], "busy");
    try_from("198.51.103.1".into(), "alice", key("alice")).await.assert_status_ok();
    // Athion saw every try the address let through but the held one.
    assert_eq!(athion.asked("login"), 12 + 12 + 10 + 10 + 1);
}

/// A key check from one of the account's computers (its session said which computer it is, and the
/// latest key backup version seals the backup key for that computer) says so to Athion
/// (`sealed: true`), which gives such a computer a failure budget nothing else can use up. Any
/// other session (none said, or one not sealed) says nothing of the kind.
#[tokio::test]
async fn a_key_check_says_sealed_only_from_a_sealed_computer() {
    let (server, pool, athion) = setup().await;
    let (alice_id, mac) = signed_in_at(&pool, "alice", 2).await;
    // Alice's Mac sets up, sealing the backup key for itself.
    let first = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": common::public_key(1), "sealedKey": "c2VhbGVk",
        "deviceKeys": { "test-computer-00": "c2VhbGVk" }, "data": "ring", "pastPublicKeys": [],
    }));
    common::bind(&server, &mac, &first).await;
    let grant = common::grant_for(&server, &mac, &first).await;
    let res = server.put("/api/users/me/dm-key-backup").authorization_bearer(&mac).add_header("x-flux-reauth", grant).json(&first).await;
    res.assert_status_ok();
    // A computer of hers the backup doesn't seal, and a session that never said which it is.
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    server.put("/api/users/me/dm-devices/laptop-000000000").authorization_bearer(&laptop).await.assert_status(StatusCode::NO_CONTENT);
    let fresh = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();

    let confirm = json!({ "authKey": key("alice") });
    let mac_device = athion::session_id("test-computer-00");
    for (token, sealed, device) in [(&mac, Some(true), Some(mac_device.clone())), (&laptop, None, None), (&fresh, None, None)] {
        assert_eq!(post(&server, "confirm", Some(token), confirm.clone()).await.0, StatusCode::OK);
        let (_, sent) = athion.requests().last().cloned().unwrap();
        assert_eq!(
            (sent["session"].clone(), sent.get("sealed").cloned(), sent.get("device").cloned()),
            (json!(athion::session_id(token)), sealed.map(Value::from), device.map(Value::from))
        );
    }
    // The other key checks say it the same way.
    let keep = json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(3), "epoch": 2 });
    let replace = json!({ "authKey": key("alice"), "dmVault": athion::dm_vault(4), "current": athion::dm_vault(1) });
    for (route, body) in [("vault", keep.clone()), ("vault-replace", replace)] {
        post(&server, route, Some(&mac), body.clone()).await;
        assert_eq!(athion.requests().last().unwrap().1["sealed"], true, "{route}");
        post(&server, route, Some(&fresh), body).await;
        assert!(athion.requests().last().unwrap().1.get("sealed").is_none(), "{route}");
    }
    assert_eq!(post(&server, "change", Some(&mac), new_password("alice", "alice-new")).await.0, StatusCode::OK);
    assert_eq!(athion.requests().last().unwrap().1["sealed"], true);
}

/// A password set through Flux can't set athion.me's sign-in: a body with athion.me's key hash is
/// refused before Athion, for a change and for a first password.
#[tokio::test]
async fn athion_me_s_key_hash_never_goes_through_flux() {
    let (server, pool, athion) = setup_with(vec![alice(), riley()], common::test_config()).await;
    let (_, alice) = signed_in_at(&pool, "alice", 2).await;
    let (_, riley) = common::create_test_user(&pool, "riley").await;
    let mut change = new_password("alice", "alice-new");
    change["webKeyHash"] = json!(athion::web_key_hash("alice-new"));
    let (status, _) = post(&server, "change", Some(&alice), change).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let mut first = first_password(&athion::credential("the-token"));
    first["webKeyHash"] = json!(athion::web_key_hash("riley"));
    assert_eq!(post(&server, "first", Some(&riley), first).await.0, StatusCode::BAD_REQUEST);
    assert!(athion.requests().is_empty());
    assert_eq!(athion.account("alice@test.com").web_key_hash, Some(athion::web_key_hash("alice")));
}

/// A session proves the password by signing in with it, choosing the first one, or having Athion
/// take a key from it; from then on its key checks say `proven: true` (kept on the session row).
/// Sessions from Athion's page or a setup code start without; a session a password change keeps
/// is proven.
#[tokio::test]
async fn a_session_that_proved_the_password_says_so() {
    let (server, pool, athion) = setup_with(vec![alice(), riley()], common::test_config()).await;
    let proven_flag = |sent: &Value| sent.get("proven").cloned();
    let confirm = json!({ "authKey": key("alice") });
    // Signed in with the password: proven from its first check.
    let (_, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    let signed_in = body["token"].as_str().unwrap().to_string();
    post(&server, "confirm", Some(&signed_in), confirm.clone()).await;
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), Some(json!(true)));
    // From Athion's page (any session made without the password): not until a check goes through.
    let alice_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE email = 'alice@test.com'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    let by_page = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    assert_eq!(post(&server, "confirm", Some(&by_page), json!({ "authKey": key("guess") })).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), None);
    post(&server, "confirm", Some(&by_page), confirm.clone()).await;
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), None);
    post(&server, "confirm", Some(&by_page), confirm.clone()).await;
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), Some(json!(true)));
    // A restart doesn't forget it.
    let server = common::serve(pool.clone(), Config { athion_url: athion.url.clone(), ..common::test_config() });
    post(&server, "confirm", Some(&by_page), confirm.clone()).await;
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), Some(json!(true)));
    // The session a password change keeps is proven: here one that never checked before.
    let changer = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    assert_eq!(post(&server, "change", Some(&changer), new_password("alice", "alice-new")).await.0, StatusCode::OK);
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), None);
    post(&server, "confirm", Some(&changer), json!({ "authKey": key("alice-new") })).await;
    assert_eq!(proven_flag(&athion.requests().last().unwrap().1), Some(json!(true)));
    // Choosing the first password proves it.
    let (_, riley_token) = common::create_test_user(&pool, "riley").await;
    let proven: bool = sqlx::query_scalar(r#"SELECT password_proven != 0 FROM "session" WHERE token = ?"#)
        .bind(&riley_token)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!proven);
    assert_eq!(post(&server, "first", Some(&riley_token), first_password(&athion::credential("the-token"))).await.0, StatusCode::OK);
    let proven: bool = sqlx::query_scalar(r#"SELECT password_proven != 0 FROM "session" WHERE token = ?"#)
        .bind(&riley_token)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(proven);
}

/// Claiming computers: the sessions that never proved the password share the account's ten new
/// ids a day; one that proved it isn't held off by them, and has ten of its own. A session from
/// Athion's page that couldn't claim can once a check with the password went through.
#[tokio::test]
async fn a_session_that_proved_the_password_claims_on_its_own_budget() {
    let (server, pool, _athion) = setup().await;
    let (alice_id, _) = signed_in_at(&pool, "alice", 2).await;
    let touch = |token: String, id: String| server.put(&format!("/api/users/me/dm-devices/{id}")).authorization_bearer(token);
    let new_session = || flux_server::auth::create_session(&pool, &alice_id);
    // Ten new ids from sessions that never proved the password: the account's shared ten.
    for i in 0..10 {
        touch(new_session().await.unwrap(), format!("pc-{i:013}")).await.assert_status(StatusCode::NO_CONTENT);
    }
    let by_page = new_session().await.unwrap();
    let held = touch(by_page.clone(), "laptop-000000000".into()).await;
    assert_eq!((held.status_code(), held.json::<Value>()["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    // It proves the password, and claims.
    assert_eq!(post(&server, "confirm", Some(&by_page), json!({ "authKey": key("alice") })).await.0, StatusCode::OK);
    touch(by_page.clone(), "laptop-000000000".into()).await.assert_status(StatusCode::NO_CONTENT);
    // A session signed in with the password claims too, the shared ten used up or not.
    let (_, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    let signed_in = body["token"].as_str().unwrap().to_string();
    touch(signed_in, "mac-000000000000".into()).await.assert_status(StatusCode::NO_CONTENT);
    // The shared ten stay used up for the others.
    touch(new_session().await.unwrap(), "pc-0000000000010".into()).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // A proven session's own ten hold: here one that has claimed ten today already (a session is
    // one computer, so it can't through the app; the count stands in for it).
    let (_, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    let busy = body["token"].as_str().unwrap().to_string();
    let busy_id: String = sqlx::query_scalar(r#"SELECT id FROM "session" WHERE token = ?"#).bind(&busy).fetch_one(&pool).await.unwrap();
    for i in 0..10 {
        sqlx::query("INSERT INTO dm_device_claims (user_id, device_id, claimed_at, session_id, proven) VALUES (?, ?, ?, ?, 1)")
            .bind(&alice_id)
            .bind(format!("gone-{i}"))
            .bind(chrono::Utc::now().to_rfc3339())
            .bind(&busy_id)
            .execute(&pool)
            .await
            .unwrap();
    }
    touch(busy, "eleventh-0000000".into()).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // Another proven session is not held off by that one's.
    let (_, body) = post(&server, "login", None, sign_in("alice", &key("alice"))).await;
    touch(body["token"].as_str().unwrap().to_string(), "phone-0000000000".into()).await.assert_status(StatusCode::NO_CONTENT);
}

/// A login's wrong passwords never refuse a sign-in by themselves. While there are ten in the
/// window, an address that gave one is held off before Athion is asked, the right password too; a
/// fresh address is still asked, and gets in with the right one.
#[tokio::test]
async fn a_login_full_of_wrong_passwords_holds_off_only_the_addresses_that_gave_them() {
    let (server, _, athion) = setup().await;
    let try_from = |from: &str, auth_key: String| {
        server
            .post("/api/auth/password/login")
            .add_header("x-forwarded-for", from.to_string())
            .json(&sign_in("alice", &auth_key))
    };
    for i in 0..10 {
        try_from(&format!("203.0.113.{i}"), key("guess")).await.assert_status(StatusCode::UNAUTHORIZED);
    }
    // A repeat address, wrong or right: held off, and Athion isn't asked.
    for auth_key in [key("guess"), key("alice")] {
        let held = try_from("203.0.113.3", auth_key).await;
        assert_eq!((held.status_code(), held.json::<Value>()["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    }
    assert_eq!(athion.asked("login"), 10);
    // A fresh address is asked: a wrong password is wrong (and counted), the right one gets in.
    try_from("203.0.113.50", key("guess")).await.assert_status(StatusCode::UNAUTHORIZED);
    try_from("203.0.113.51", key("alice")).await.assert_status_ok();
    // The one that just gave a wrong one is held off now too.
    try_from("203.0.113.50", key("alice")).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(athion.asked("login"), 12);
}

// An account from before Athion stopped receiving passwords (a bcrypt hash there): `login` answers
// 409 `upgrade`, and the app moves it over with the same password (`upgrade`, signed out, or
// `confirm-upgrade`, from a session it already has). The password goes to Athion that once, on
// that route only (the fake fails a test whose server sends it anywhere else).

/// The password Carol had before Athion's new scheme, and still has.
const CAROLS_PASSWORD: &str = "carol's own password, as she always typed it";

/// What the app sends to move an account over: the password as typed, and the keys it derived
/// from it with a fresh salt (`seed` stands in for that password's keys).
fn moving_over(password: &str, seed: &str) -> Value {
    json!({
        "password": password,
        "salt": athion::salt(42),
        "kdf": athion::issued_kdf(),
        "authKey": key(seed),
        "webKeyHash": athion::web_key_hash(seed),
    })
}

fn with_login(login: &str, mut body: Value) -> Value {
    body["login"] = json!(login);
    body
}

async fn is_proven(pool: &sqlx::SqlitePool, token: &str) -> bool {
    sqlx::query_scalar(r#"SELECT password_proven != 0 FROM "session" WHERE token = ?"#)
        .bind(token)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_account_from_before_signs_in_with_the_password_it_has_and_moves_over_on_the_way() {
    let (server, pool, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD)], common::test_config()).await;
    // A session from before (Athion's page, Flux 0.7), which the move over ends.
    let (old_id, old_token) = common::create_test_user(&pool, "carol").await;

    let (status, body) = post(&server, "login", None, sign_in("carol", &key("anything"))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("upgrade")));

    let response = server
        .post("/api/auth/password/upgrade")
        .json(&with_login(" Carol@Test.com ", moving_over(CAROLS_PASSWORD, "carol-moved")))
        .await;
    response.assert_status_ok();
    let cookie = response.header("set-cookie");
    let body: Value = response.json();
    let token = body["token"].as_str().unwrap().to_string();
    assert!(cookie.to_str().unwrap().starts_with(&format!("better-auth.session_token={token};")));
    assert_eq!(body["user"]["id"], json!(old_id), "the same Flux account");
    assert_eq!(body["vault"], json!({ "dmVault": null, "epoch": 1 }));
    // Athion got the login (normalized), the password once, and the keys; nothing else.
    assert_eq!(
        athion.requests().last().unwrap(),
        &("upgrade".to_string(), with_login("carol@test.com", moving_over(CAROLS_PASSWORD, "carol-moved")))
    );
    let carol = athion.account("carol@test.com");
    assert_eq!(
        (carol.auth_key, carol.web_key_hash, carol.old_password),
        (Some(key("carol-moved")), Some(athion::web_key_hash("carol-moved")), None)
    );

    // Signed in and proven, as a sign-in with the password is; the session from before has ended.
    assert!(alive(&server, &token).await && is_proven(&pool, &token).await);
    assert!(!alive(&server, &old_token).await, "the epoch Athion moved on ends the sessions from before");
    assert_eq!(known_epoch(&pool, &old_id).await, 1);

    // From now on the same password's keys sign in as anyone's do.
    let (status, again) = post(&server, "login", None, sign_in("carol", &key("carol-moved"))).await;
    assert_eq!((status, again["vault"]["epoch"].clone()), (StatusCode::OK, json!(1)));
    // Moved over already: refused as a wrong password, and nothing changes.
    let (status, body) = post(&server, "upgrade", None, with_login("carol", moving_over(CAROLS_PASSWORD, "carol-again"))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));
    assert_eq!(athion.account("carol@test.com").auth_key, Some(key("carol-moved")));
}

#[tokio::test]
async fn a_wrong_password_moves_nothing_over_and_signs_nobody_in() {
    let (server, pool, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD), alice()], common::test_config()).await;
    for login in ["carol", "nobody", "alice"] {
        let response = server
            .post("/api/auth/password/upgrade")
            .json(&with_login(login, moving_over("not her password", "guess")))
            .await;
        assert_eq!(response.status_code(), StatusCode::UNAUTHORIZED, "{login}");
        assert!(response.maybe_header("set-cookie").is_none());
        let body: Value = response.json();
        assert_eq!(
            (body["reason"].as_str(), body["error"].as_str()),
            (Some("invalid"), Some("Wrong email, username or password")),
            "{login}"
        );
    }
    // Alice's account moved over long ago: no password is a way in here for it.
    let (status, _) = post(&server, "upgrade", None, with_login("alice", moving_over(CAROLS_PASSWORD, "alice"))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(athion.account("carol@test.com").old_password.is_some(), "still from before");
    let users: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "user""#).fetch_one(&pool).await.unwrap();
    assert_eq!(users, 0);
}

#[tokio::test]
async fn what_isnt_a_password_and_its_keys_never_reaches_athion() {
    let (server, _, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD)], common::test_config()).await;
    let right = with_login("carol", moving_over(CAROLS_PASSWORD, "carol-moved"));
    let without = |field: &str| {
        let mut body = right.clone();
        body.as_object_mut().unwrap().remove(field);
        body
    };
    let changed = |field: &str, value: Value| {
        let mut body = right.clone();
        body[field] = value;
        body
    };
    for (i, body) in [
        without("password"),
        changed("password", json!("")),
        changed("password", json!(42)),
        changed("password", json!("x".repeat(1025))),
        without("webKeyHash"),
        changed("webKeyHash", json!("short")),
        without("authKey"),
        changed("salt", json!("too-short")),
        changed("kdf", json!({ "alg": "argon2id", "m": 8192, "t": 3, "p": 1 })),
        without("login"),
        changed("login", json!("a".repeat(321))),
    ]
    .into_iter()
    .enumerate()
    {
        // Each from an address of its own: every try counts in its address's 10 before it is read.
        let response = server
            .post("/api/auth/password/upgrade")
            .add_header("x-forwarded-for", format!("192.0.2.{i}"))
            .json(&body)
            .await;
        assert_eq!(response.status_code(), StatusCode::BAD_REQUEST, "{body}");
    }
    assert_eq!(athion.asked("upgrade"), 0);
    // Without the app secret: 503, and Athion isn't asked.
    let no_secret = Config { athion_app_secret: None, ..common::test_config() };
    let (server, _, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD)], no_secret).await;
    assert_eq!(post(&server, "upgrade", None, right).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(athion.requests().is_empty());
}

/// Moving over is a sign-in: it counts in the address's tries with `login`, and a wrong password
/// counts against the login as a wrong key does.
#[tokio::test]
async fn moving_over_counts_in_the_same_limits_as_signing_in() {
    let (server, _, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD)], common::test_config()).await;
    let from = |address: &'static str, route: &str, body: Value| {
        server
            .post(&format!("/api/auth/password/{route}"))
            .add_header("x-forwarded-for", address)
            .json(&body)
    };
    for _ in 0..5 {
        from("198.51.100.7", "login", sign_in("carol", &key("anything"))).await.assert_status(StatusCode::CONFLICT);
    }
    for _ in 0..5 {
        from("198.51.100.7", "upgrade", with_login("carol", moving_over("not it", "guess")))
            .await
            .assert_status(StatusCode::UNAUTHORIZED);
    }
    let held = from("198.51.100.7", "upgrade", with_login("carol", moving_over(CAROLS_PASSWORD, "carol-moved"))).await;
    assert_eq!(
        (held.status_code(), held.json::<Value>()["reason"].clone()),
        (StatusCode::TOO_MANY_REQUESTS, json!("busy")),
        "sign-ins and moving over share the address's 10"
    );
    // Five more wrong ones from elsewhere: ten for the login. An address that gave one waits, the
    // right password too, before Athion is asked; a fresh address is asked, and moves it over.
    for address in ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4", "203.0.113.5"] {
        from(address, "upgrade", with_login("carol", moving_over("not it", "guess")))
            .await
            .assert_status(StatusCode::UNAUTHORIZED);
    }
    let asked = athion.asked("upgrade");
    from("203.0.113.3", "upgrade", with_login("carol", moving_over(CAROLS_PASSWORD, "carol-moved")))
        .await
        .assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(athion.asked("upgrade"), asked);
    from("203.0.113.9", "upgrade", with_login("carol", moving_over(CAROLS_PASSWORD, "carol-moved")))
        .await
        .assert_status_ok();
}

/// A computer signed in to an account from before (a session from Flux 0.7, or Athion's page):
/// entering the password there moves the account over, keeping that session.
#[tokio::test]
async fn a_session_from_before_moves_its_account_over_with_the_password_and_stays() {
    let (server, pool, athion) = setup_with(vec![Account::from_before("carol", CAROLS_PASSWORD)], common::test_config()).await;
    let (carol_id, token) = common::create_test_user(&pool, "carol").await;
    let other = flux_server::auth::create_session(&pool, &carol_id).await.unwrap();

    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("anything") })).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("upgrade")));
    let unsigned = post(&server, "confirm-upgrade", None, moving_over(CAROLS_PASSWORD, "carol-moved")).await.0;
    assert_eq!(unsigned, StatusCode::UNAUTHORIZED, "signed in only");
    let (status, body) = post(&server, "confirm-upgrade", Some(&token), moving_over("not it", "guess")).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));

    let (status, body) = post(&server, "confirm-upgrade", Some(&token), moving_over(CAROLS_PASSWORD, "carol-moved")).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "vault": { "dmVault": null, "epoch": 1 } })));
    // Athion was asked for the session's own account, by its email, naming the session.
    let (route, asked) = athion.requests().last().unwrap().clone();
    assert_eq!(route, "upgrade");
    assert_eq!((asked["email"].clone(), asked["session"].clone()), (json!("carol@test.com"), json!(athion::session_id(&token))));
    assert!(asked.get("login").is_none());
    // This session stays, proven; the account's other one ends with the epoch.
    assert!(alive(&server, &token).await && is_proven(&pool, &token).await);
    assert!(!alive(&server, &other).await);
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("carol-moved"), "binding": binding("setup", 1) })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["grant"].is_string(), "the keys the app derived confirm a key change from then on");
}
