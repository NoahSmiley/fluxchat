//! Signing in and confirming it's you with the password (crates/server/src/routes/auth/password.rs,
//! src/accounts.rs): signing in starts a session and hands back the DM vault; a confirmation that
//! names a key change gives the grant the key backup takes, within the budgets; the vault is kept,
//! replaced and dropped as the app's copies of it expect; and a new password ends every session but
//! the one that chose it.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::accounts::{self, auth_key, dm_vault, new_password, user_with_password};
use common::ws_helpers::{drain_messages, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

async fn setup_with(config: Config) -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    (common::serve(pool.clone(), config), pool)
}

async fn setup() -> (TestServer, sqlx::SqlitePool) {
    setup_with(common::test_config()).await
}

/// Posts to /api/auth/password/`route`, signed in with `token` if given: the status and the body.
async fn post(server: &TestServer, route: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    let mut req = server.post(&format!("/api/auth/password/{route}"));
    if let Some(token) = token {
        req = req.authorization_bearer(token);
    }
    let res = req.json(&body).await;
    (res.status_code(), serde_json::from_str(&res.text()).unwrap_or(Value::Null))
}

async fn login_from(server: &TestServer, from: &str, login: &str, password: &str) -> StatusCode {
    server
        .post("/api/auth/password/login")
        .add_header("x-forwarded-for", from.to_string())
        .json(&json!({ "login": login, "authKey": auth_key(password) }))
        .await
        .status_code()
}

async fn login(server: &TestServer, login: &str, password: &str) -> (StatusCode, Value) {
    post(server, "login", None, json!({ "login": login, "authKey": auth_key(password) })).await
}

async fn alive(server: &TestServer, token: &str) -> bool {
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(token).await.json();
    !session.is_null()
}

async fn vault_status(server: &TestServer, token: &str) -> Value {
    server.get("/api/auth/password/vault-status").authorization_bearer(token).await.json()
}

async fn is_proven(pool: &sqlx::SqlitePool, token: &str) -> bool {
    sqlx::query_scalar(r#"SELECT password_proven != 0 FROM "session" WHERE token = ?"#)
        .bind(token)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn change(old: &str, new: &str) -> Value {
    let mut body = new_password(new);
    body["oldAuthKey"] = json!(auth_key(old));
    body
}

#[tokio::test]
async fn prelogin_gives_the_salt_and_parameters_for_any_login() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    let known = json!({ "salt": accounts::salt(5), "kdf": accounts::issued_kdf() });
    for login in ["alice", " ALICE ", "alice@test.com"] {
        assert_eq!(post(&server, "prelogin", None, json!({ "login": login })).await, (StatusCode::OK, known.clone()), "{login:?}");
    }
    // Nobody's, and an account without a password, look like any other: a salt of their own, the
    // same each time.
    common::create_test_user(&pool, "nokey").await;
    let mut salts = std::collections::HashSet::new();
    for login in ["nobody", "nobody2", "nokey"] {
        let (status, first) = post(&server, "prelogin", None, json!({ "login": login })).await;
        assert_eq!((status, &first["kdf"]), (StatusCode::OK, &accounts::issued_kdf()));
        assert_eq!(first["salt"].as_str().unwrap().len(), 22);
        assert_eq!(first, post(&server, "prelogin", None, json!({ "login": login })).await.1);
        assert!(salts.insert(first["salt"].to_string()));
    }
    for bad in [json!({}), json!({ "login": "" }), json!({ "login": "  " }), json!({ "login": 5 }), json!({ "login": "a".repeat(321) })] {
        assert_eq!(post(&server, "prelogin", None, bad.clone()).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
}

/// A made-up salt depends on this database's own secret, so it can't be told from a real one by
/// working it out, or by asking another Flux server.
#[tokio::test]
async fn made_up_salts_differ_between_databases() {
    let mut salts = Vec::new();
    for _ in 0..2 {
        let (server, _) = setup().await;
        salts.push(post(&server, "prelogin", None, json!({ "login": "nobody" })).await.1["salt"].clone());
    }
    assert_ne!(salts[0], salts[1]);
}

#[tokio::test]
async fn prelogins_are_limited_per_address() {
    let (server, _) = setup().await;
    let ask = |from: &'static str| {
        server.post("/api/auth/password/prelogin").add_header("x-forwarded-for", from).json(&json!({ "login": "alice" }))
    };
    for _ in 0..20 {
        ask("198.51.100.1").await.assert_status_ok();
    }
    let res = ask("198.51.100.1").await;
    res.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(res.json::<Value>()["reason"], "busy");
    ask("198.51.100.2").await.assert_status_ok();
}

#[tokio::test]
async fn the_password_signs_in_and_hands_back_the_vault() {
    let (server, pool) = setup().await;
    let (alice, first) = user_with_password(&pool, "alice").await;
    let kept = post(&server, "vault", Some(&first), json!({ "authKey": auth_key("alice"), "dmVault": dm_vault(1), "epoch": 0 })).await;
    assert_eq!(kept, (StatusCode::OK, json!({ "epoch": 0 })));
    for name in ["alice", "\u{FEFF}Alice\t", "ALICE@test.com"] {
        let res = server.post("/api/auth/password/login").json(&json!({ "login": name, "authKey": auth_key("alice") })).await;
        res.assert_status_ok();
        let body: Value = res.json();
        let token = body["token"].as_str().unwrap();
        assert_eq!(body["user"]["id"], json!(alice));
        assert_eq!(body["user"]["username"], "alice");
        assert_eq!(body["vault"], json!({ "dmVault": dm_vault(1), "epoch": 0 }));
        assert!(res.header("set-cookie").to_str().unwrap().contains(token));
        assert!(alive(&server, token).await && is_proven(&pool, token).await);
    }
    // Signing in ends nothing else.
    assert!(alive(&server, &first).await);
}

#[tokio::test]
async fn a_wrong_login_or_password_signs_nobody_in_and_they_look_the_same() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    user_with_password(&pool, "bob").await;
    common::create_test_user(&pool, "nokey").await;
    let wrong = login(&server, "alice", "bob").await;
    assert_eq!((wrong.0, &wrong.1["reason"]), (StatusCode::UNAUTHORIZED, &json!("invalid")));
    assert!(wrong.1.get("token").is_none());
    for (name, password) in [("nobody", "alice"), ("nokey", "nokey"), ("bob", "alice")] {
        assert_eq!(login(&server, name, password).await, wrong, "{name}");
    }
}

/// The password itself is no field of any route: what an app sends besides is ignored, and never
/// kept.
#[tokio::test]
async fn a_password_that_comes_along_is_kept_nowhere() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let mut body = change("alice", "new one");
    body["password"] = json!("correct horse battery staple");
    assert_eq!(post(&server, "change", Some(&token), body).await.0, StatusCode::OK);
    let kept: Vec<(String, String)> = sqlx::query_as("SELECT verifier, salt FROM credentials").fetch_all(&pool).await.unwrap();
    assert_eq!(kept.len(), 1);
    // Nor is the key: only its hash.
    assert_ne!(kept[0].0, auth_key("new one"));
    assert_eq!(kept[0].1, accounts::salt(7));
}

#[tokio::test]
async fn what_isnt_a_login_and_an_auth_key_is_refused() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    for bad in [
        json!({}),
        json!({ "login": "alice" }),
        json!({ "login": "alice", "authKey": "short" }),
        json!({ "login": "alice", "authKey": format!("{}=", "A".repeat(42)) }),
        json!({ "login": 1, "authKey": auth_key("alice") }),
        json!({ "login": "", "authKey": auth_key("alice") }),
        json!({ "login": "alice", "authKey": null }),
    ] {
        assert_eq!(post(&server, "login", None, bad.clone()).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
}

#[tokio::test]
async fn sign_ins_are_limited_per_address_an_ipv6_one_by_its_64() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    for _ in 0..10 {
        assert_eq!(login_from(&server, "198.51.100.1", "alice", "alice").await, StatusCode::OK);
    }
    assert_eq!(login_from(&server, "198.51.100.1", "alice", "alice").await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(login_from(&server, "198.51.100.2", "alice", "alice").await, StatusCode::OK);
    for i in 0..10 {
        assert_eq!(login_from(&server, &format!("2001:db8:1:2::{i}"), "alice", "alice").await, StatusCode::OK);
    }
    assert_eq!(login_from(&server, "2001:db8:1:2:ffff::1", "alice", "alice").await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(login_from(&server, "2001:db8:1:3::1", "alice", "alice").await, StatusCode::OK);
}

/// A login full of wrong passwords holds off only the addresses that gave them: the member still
/// signs in from anywhere else, and nobody can lock them out with guesses.
#[tokio::test]
async fn a_login_full_of_wrong_passwords_holds_off_only_the_addresses_that_gave_them() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    user_with_password(&pool, "bob").await;
    for i in 0..10 {
        // However it is written, it is one login.
        let name = if i % 2 == 0 { "alice" } else { " ALICE " };
        assert_eq!(login_from(&server, &format!("198.51.100.{}", i % 5), name, "guess").await, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(login_from(&server, "198.51.100.1", "alice", "alice").await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(login_from(&server, "198.51.100.1", "bob", "bob").await, StatusCode::OK);
    assert_eq!(login_from(&server, "203.0.113.9", "alice", "alice").await, StatusCode::OK);
    // A wrong one from there counts, and holds that address off too.
    assert_eq!(login_from(&server, "203.0.113.9", "alice", "guess").await, StatusCode::UNAUTHORIZED);
    assert_eq!(login_from(&server, "203.0.113.9", "alice", "alice").await, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn only_wrong_passwords_count_against_a_login() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    for i in 0..12 {
        assert_eq!(login_from(&server, &format!("198.51.100.{i}"), "alice", "alice").await, StatusCode::OK);
    }
    // One wrong one from an address: the login isn't full, so it goes on.
    assert_eq!(login_from(&server, "198.51.100.0", "alice", "guess").await, StatusCode::UNAUTHORIZED);
    assert_eq!(login_from(&server, "198.51.100.0", "alice", "alice").await, StatusCode::OK);
}

#[tokio::test]
async fn confirming_gives_the_vault_and_with_a_key_change_its_grant() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    assert!(!is_proven(&pool, &token).await);
    let ok = json!({ "vault": { "dmVault": null, "epoch": 0 } });
    assert_eq!(post(&server, "confirm", Some(&token), json!({ "authKey": auth_key("alice") })).await, (StatusCode::OK, ok));
    assert!(is_proven(&pool, &token).await);
    let binding = json!({ "action": "setup", "keyId": common::key_id(&common::public_key(1)) });
    let (status, answer) = post(&server, "confirm", Some(&token), json!({ "authKey": auth_key("alice"), "binding": binding })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(answer["grant"].as_str().is_some_and(|g| g.len() == 64), "{answer}");

    let (status, answer) = post(&server, "confirm", Some(&token), json!({ "authKey": auth_key("guess"), "binding": binding })).await;
    assert_eq!((status, &answer["reason"], answer.get("grant")), (StatusCode::UNAUTHORIZED, &json!("invalid"), None));
    for bad in [json!({ "action": "setup" }), json!({ "action": "steal", "keyId": "k" }), json!("setup"), json!({ "action": "setup", "keyId": "short" })] {
        let body = json!({ "authKey": auth_key("alice"), "binding": bad });
        assert_eq!(post(&server, "confirm", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
}

#[tokio::test]
async fn every_check_of_the_password_counts_against_the_budgets() {
    let (server, pool) = setup_with(Config { approval_starts_per_minute: 4, ..common::test_config() }).await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let key = auth_key("alice");
    let checks = [
        ("confirm", json!({ "authKey": key })),
        ("vault", json!({ "authKey": key, "dmVault": dm_vault(1), "epoch": 0 })),
        ("vault-replace", json!({ "authKey": key, "dmVault": dm_vault(2), "current": dm_vault(1) })),
        ("change", change("guess", "new")),
    ];
    for (route, body) in &checks {
        assert_ne!(post(&server, route, Some(&token), body.clone()).await.0, StatusCode::TOO_MANY_REQUESTS, "{route}");
    }
    for (route, body) in &checks {
        assert_eq!(post(&server, route, Some(&token), body.clone()).await.0, StatusCode::TOO_MANY_REQUESTS, "{route}");
    }
}

/// A session that keeps guessing is held off for a while, whatever its budget a minute; the
/// person's other sessions aren't.
#[tokio::test]
async fn wrong_passwords_hold_off_the_session_that_gave_them() {
    let (server, pool) = setup().await;
    let (alice, thief) = user_with_password(&pool, "alice").await;
    let mac = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    for i in 0..20 {
        let (route, body) = match i % 2 {
            0 => ("confirm", json!({ "authKey": auth_key("guess") })),
            _ => ("change", change("guess", "mine now")),
        };
        assert_eq!(post(&server, route, Some(&thief), body).await.0, StatusCode::UNAUTHORIZED);
    }
    let right = json!({ "authKey": auth_key("alice") });
    assert_eq!(post(&server, "confirm", Some(&thief), right.clone()).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(post(&server, "confirm", Some(&mac), right).await.0, StatusCode::OK);
}

#[tokio::test]
async fn the_first_vault_is_kept_and_only_the_first() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let keep = |n: u8, epoch: Value, password: &str| json!({ "authKey": auth_key(password), "dmVault": dm_vault(n), "epoch": epoch });
    assert_eq!(vault_status(&server, &token).await, json!({ "epoch": 0, "vault": false }));
    let (status, answer) = post(&server, "vault", Some(&token), keep(1, json!(1), "alice")).await;
    assert_eq!((status, &answer["reason"], &answer["epoch"]), (StatusCode::CONFLICT, &json!("epoch"), &json!(0)));
    assert_eq!(post(&server, "vault", Some(&token), keep(1, json!(0), "guess")).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(vault_status(&server, &token).await["vault"], false);
    assert_eq!(post(&server, "vault", Some(&token), keep(1, json!(0), "alice")).await, (StatusCode::OK, json!({ "epoch": 0 })));
    assert_eq!(vault_status(&server, &token).await, json!({ "epoch": 0, "vault": true }));
    let (status, answer) = post(&server, "vault", Some(&token), keep(2, json!(0), "alice")).await;
    assert_eq!((status, &answer["reason"]), (StatusCode::CONFLICT, &json!("exists")));
    let (_, answer) = post(&server, "confirm", Some(&token), json!({ "authKey": auth_key("alice") })).await;
    assert_eq!(answer["vault"]["dmVault"], json!(dm_vault(1)));
    for epoch in [json!(-1), json!(0.5), json!("0"), json!(null), json!(u64::MAX)] {
        assert_eq!(post(&server, "vault", Some(&token), keep(1, epoch.clone(), "alice")).await.0, StatusCode::BAD_REQUEST, "{epoch}");
    }
    for vault in ["", "v1.x.y", "v2"] {
        let body = json!({ "authKey": auth_key("alice"), "dmVault": vault, "epoch": 0 });
        assert_eq!(post(&server, "vault", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{vault}");
    }
}

#[tokio::test]
async fn a_key_change_replaces_the_vault_it_was_made_against() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let replace = |n: u8, current: u8, password: &str| {
        json!({ "authKey": auth_key(password), "dmVault": dm_vault(n), "current": dm_vault(current) })
    };
    // None to replace.
    let (status, answer) = post(&server, "vault-replace", Some(&token), replace(2, 1, "alice")).await;
    assert_eq!((status, &answer["reason"], &answer["epoch"]), (StatusCode::CONFLICT, &json!("changed"), &json!(0)));
    post(&server, "vault", Some(&token), json!({ "authKey": auth_key("alice"), "dmVault": dm_vault(1), "epoch": 0 })).await;
    assert_eq!(post(&server, "vault-replace", Some(&token), replace(2, 1, "guess")).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(post(&server, "vault-replace", Some(&token), replace(2, 1, "alice")).await, (StatusCode::OK, json!({ "epoch": 0 })));
    // Made against the one before: another computer's change came first.
    let (status, answer) = post(&server, "vault-replace", Some(&token), replace(3, 1, "alice")).await;
    assert_eq!((status, &answer["reason"]), (StatusCode::CONFLICT, &json!("changed")));
    let (_, answer) = post(&server, "confirm", Some(&token), json!({ "authKey": auth_key("alice") })).await;
    assert_eq!(answer["vault"], json!({ "dmVault": dm_vault(2), "epoch": 0 }));
}

#[tokio::test]
async fn a_password_change_drops_the_vault_and_ends_the_other_sessions() {
    let (server, pool) = setup().await;
    let (alice, token) = user_with_password(&pool, "alice").await;
    let (_, bob) = user_with_password(&pool, "bob").await;
    let other = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    post(&server, "vault", Some(&token), json!({ "authKey": auth_key("alice"), "dmVault": dm_vault(1), "epoch": 0 })).await;

    assert_eq!(post(&server, "change", Some(&token), change("guess", "new one")).await.0, StatusCode::UNAUTHORIZED);
    for missing in ["salt", "kdf", "authKey", "oldAuthKey"] {
        let mut body = change("alice", "new one");
        body.as_object_mut().unwrap().remove(missing);
        assert_eq!(post(&server, "change", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{missing}");
    }
    let mut weak = change("alice", "new one");
    weak["kdf"]["m"] = json!(1024);
    assert_eq!(post(&server, "change", Some(&token), weak).await.0, StatusCode::BAD_REQUEST);
    assert!(alive(&server, &other).await, "a refused change ended a session");

    assert_eq!(post(&server, "change", Some(&token), change("alice", "new one")).await, (StatusCode::OK, json!({ "epoch": 1 })));
    assert!(alive(&server, &token).await && !alive(&server, &other).await && alive(&server, &bob).await);
    assert_eq!(vault_status(&server, &token).await, json!({ "epoch": 1, "vault": false }));
    // The salt is the new one's, the old password opens nothing, the new one signs in.
    assert_eq!(post(&server, "prelogin", None, json!({ "login": "alice" })).await.1["salt"], json!(accounts::salt(7)));
    assert_eq!(login(&server, "alice", "alice").await.0, StatusCode::UNAUTHORIZED);
    let (status, answer) = login(&server, "alice", "new one").await;
    assert_eq!((status, &answer["vault"]), (StatusCode::OK, &json!({ "dmVault": null, "epoch": 1 })));
    // A vault made for the password before is refused by its epoch.
    let late = json!({ "authKey": auth_key("new one"), "dmVault": dm_vault(1), "epoch": 0 });
    let (status, answer) = post(&server, "vault", Some(&token), late).await;
    assert_eq!((status, &answer["reason"], &answer["epoch"]), (StatusCode::CONFLICT, &json!("epoch"), &json!(1)));
}

/// Whether the server closes the connection within a few seconds.
async fn closed(ws: &mut WsStream) -> bool {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match ws.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .is_ok()
}

#[tokio::test]
async fn a_password_change_closes_the_other_sessions_connections() {
    let (base, pool) = start_server_with(common::test_config()).await;
    let (alice, token) = user_with_password(&pool, "alice").await;
    let other = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    let mut kept = ws_connect(&base, &token).await;
    let mut ended = ws_connect(&base, &other).await;
    drain_messages(&mut kept).await;
    let res = reqwest::Client::new()
        .post(format!("{base}/api/auth/password/change"))
        .bearer_auth(&token)
        .json(&change("alice", "new one"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert!(closed(&mut ended).await, "the other session's connection stayed open");
    assert!(tokio::time::timeout(Duration::from_millis(300), closed(&mut kept)).await.is_err(), "the caller's connection closed");
}

#[tokio::test]
async fn all_but_signing_in_need_a_session() {
    let (server, pool) = setup().await;
    user_with_password(&pool, "alice").await;
    for (route, body) in [
        ("confirm", json!({ "authKey": auth_key("alice") })),
        ("vault", json!({ "authKey": auth_key("alice"), "dmVault": dm_vault(1), "epoch": 0 })),
        ("vault-replace", json!({ "authKey": auth_key("alice"), "dmVault": dm_vault(1), "current": dm_vault(2) })),
        ("change", change("alice", "new one")),
    ] {
        assert_eq!(post(&server, route, None, body.clone()).await.0, StatusCode::UNAUTHORIZED, "{route}");
        assert_eq!(post(&server, route, Some("made-up"), body).await.0, StatusCode::UNAUTHORIZED, "{route}");
    }
    server.get("/api/auth/password/vault-status").await.assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_session_asks_for_the_vault_status_only_so_often() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    let ask = || server.get("/api/auth/password/vault-status").authorization_bearer(&token);
    for _ in 0..30 {
        ask().await.assert_status_ok();
    }
    ask().await.assert_status(StatusCode::TOO_MANY_REQUESTS);
}

/// A username changed keeps the password, and the account's address keeps naming it: a computer
/// that hasn't heard of the new name can still confirm.
#[tokio::test]
async fn a_renamed_account_signs_in_by_its_new_name_and_its_address() {
    let (server, pool) = setup().await;
    let (_, token) = user_with_password(&pool, "alice").await;
    user_with_password(&pool, "bob").await;
    let rename = |name: &'static str| {
        server.patch("/api/users/me").authorization_bearer(&token).json(&json!({ "username": name }))
    };
    rename("Alicia").await.assert_status_ok();
    assert_eq!(login(&server, "alicia", "alice").await.0, StatusCode::OK);
    assert_eq!(login(&server, "alice@test.com", "alice").await.0, StatusCode::OK);
    assert_eq!(login(&server, "alice", "alice").await.0, StatusCode::UNAUTHORIZED);
    // Names that differ only in case are one name; her own, cased differently, is hers.
    assert!(rename("BOB").await.status_code().is_client_error());
    rename("ALICIA").await.assert_status_ok();
}
