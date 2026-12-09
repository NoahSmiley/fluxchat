//! Signing in and confirming it's you with the Athion password (crates/server/src/routes/auth/
//! password.rs). Every route checks what it is given and relays only that to Athion's
//! /api/auth/flux/* with the app secret (tests/common/athion.rs fakes Athion, and fails any test
//! whose server sends it a password); signing in starts a session and hands back the DM vault, and
//! a confirmation that names a key change gives the grant the key backup takes, within the budgets.
//! The vault's status (its epoch, and whether there is one) is the session's own account's, kept
//! a short while.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::athion::{self, Account, Athion, PASSWORD};
use flux_server::config::Config;
use serde_json::{json, Value};
use std::time::Duration;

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
    // Athion was asked for the login, trimmed, and nothing else.
    assert_eq!(athion.requests()[1], ("prelogin".to_string(), json!({ "login": "Alice" })));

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
    // Athion got the login (trimmed) and the authKey, nothing else.
    assert_eq!(athion.requests(), [("login".to_string(), sign_in("Alice@Test.com", &key("alice")))]);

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
    let upgrade = "Sign in once on athion.me to upgrade your account, then sign in here";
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
    // SIGN_INS_PER_LOGIN in 15 minutes): then even her right password waits there.
    for _ in 0..10 {
        try_from("198.51.100.1", "alice", key("guess")).await.assert_status(StatusCode::UNAUTHORIZED);
    }
    let held = try_from("198.51.100.1", "alice", key("alice")).await;
    held.assert_status(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(held.json::<Value>()["reason"], "busy");
    // That address can't try another login either.
    try_from("198.51.100.1", "bob", key("bob")).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // From anywhere else, Alice's login (however written) has had its tries; Bob's hasn't.
    try_from("198.51.100.2", " ALICE ", key("alice")).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    try_from("198.51.100.2", "bob", key("bob")).await.assert_status_ok();
    assert_eq!(athion.asked("login"), 11);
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
    assert_eq!(athion.requests(), [("confirm".to_string(), json!({ "email": "alice@test.com", "authKey": key("alice") }))]);

    // With the key change it is for: a grant besides. The change never goes to Athion.
    let (status, body) = post(&server, "confirm", Some(&token), json!({ "authKey": key("alice"), "binding": binding("start-over", 1) })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["vault"]["dmVault"], athion::dm_vault(1));
    assert_eq!(body["grant"].as_str().map(str::len), Some(64));
    assert_eq!(athion.requests()[1].1, json!({ "email": "alice@test.com", "authKey": key("alice") }));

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
        json!({ "action": "start-over", "deviceId": "laptop", "keyId": key_id }),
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
    remove["removeDevices"] = json!(["laptop"]);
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
    let change = json!({
        "oldAuthKey": key("alice"), "salt": athion::salt(9), "kdf": athion::issued_kdf(),
        "authKey": key("alice-2"), "dmVault": athion::dm_vault(9),
    });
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
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("epoch")));
    assert_eq!(athion.account("bob@test.com").dm_vault, None);

    let (status, body) = post(&server, "vault", Some(&token), keep(7, 1)).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "epoch": 1 })));
    assert_eq!(athion.account("bob@test.com").dm_vault, Some(athion::dm_vault(7)));
    let last = athion.requests().last().cloned().unwrap();
    assert_eq!(last, ("vault".to_string(), json!({ "email": "bob@test.com", "authKey": key("bob"), "dmVault": athion::dm_vault(7), "epoch": 1 })));

    // Another computer's, after: refused; the app takes the one there with confirm.
    let (status, body) = post(&server, "vault", Some(&token), keep(8, 1)).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("exists")));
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

#[tokio::test]
async fn a_password_change_sends_the_vault_sealed_anew() {
    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let change = |old: String, vault: Value| {
        json!({ "oldAuthKey": old, "salt": athion::salt(9), "kdf": athion::issued_kdf(), "authKey": key("alice-new"), "dmVault": vault })
    };
    let (status, body) = post(&server, "change", Some(&token), change(key("guess"), json!(athion::dm_vault(3)))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::UNAUTHORIZED, json!("invalid")));
    // Alice has a vault: Athion won't change her password without it sealed anew.
    assert_eq!(post(&server, "change", Some(&token), change(key("alice"), Value::Null)).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(athion.account("alice@test.com").auth_key, Some(key("alice")));

    let (status, body) = post(&server, "change", Some(&token), change(key("alice"), json!(athion::dm_vault(3)))).await;
    assert_eq!((status, body), (StatusCode::OK, json!({})));
    let mut sent = change(key("alice"), json!(athion::dm_vault(3)));
    sent["email"] = json!("alice@test.com");
    assert_eq!(athion.requests().last().cloned().unwrap(), ("password".to_string(), sent));
    let changed = athion.account("alice@test.com");
    assert_eq!((changed.auth_key, changed.dm_vault), (Some(key("alice-new")), Some(athion::dm_vault(3))));
    // The new password signs in, to the vault sealed with it; the old one doesn't.
    let (status, body) = post(&server, "login", None, sign_in("alice", &key("alice-new"))).await;
    assert_eq!((status, body["vault"]["dmVault"].clone()), (StatusCode::OK, json!(athion::dm_vault(3))));
    assert_eq!(post(&server, "login", None, sign_in("alice", &key("alice"))).await.0, StatusCode::UNAUTHORIZED);

    // Bob has no vault: his change goes without one.
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let bob_change = json!({ "oldAuthKey": key("bob"), "salt": athion::salt(8), "kdf": athion::issued_kdf(), "authKey": key("bob-new"), "dmVault": null });
    assert_eq!(post(&server, "change", Some(&bob), bob_change).await.0, StatusCode::OK);

    // What isn't a salt, Argon2id parameters every client takes, or a vault never reaches Athion.
    let asked = athion.requests().len();
    let valid = change(key("alice-new"), json!(athion::dm_vault(4)));
    for (field, bad) in [
        ("salt", json!("short")),
        ("salt", json!(format!("{}/", &athion::salt(1)[..21]))),
        ("kdf", json!({ "alg": "argon2id", "m": 8192, "t": 3, "p": 1 })),
        ("kdf", json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1, "secret": 1 })),
        ("kdf", Value::Null),
        ("dmVault", json!("v1.junk")),
        ("oldAuthKey", Value::Null),
        ("authKey", json!(&key("x")[..40])),
    ] {
        let mut body = valid.clone();
        body[field] = bad.clone();
        assert_eq!(post(&server, "change", Some(&token), body).await.0, StatusCode::BAD_REQUEST, "{field}: {bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// Riley joined with a setup code: no password yet, and Athion holds the hash of the password
/// token Riley's app keeps.
fn riley() -> Account {
    let mut riley = Account::new("riley");
    riley.auth_key = None;
    riley.password_token = Some(athion::token_hash("the-token"));
    riley
}

#[tokio::test]
async fn a_setup_code_member_chooses_a_first_password_once() {
    let (server, pool, athion) = setup_with(vec![riley()], common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "riley").await;
    let first = |hash: String| json!({ "passwordToken": hash, "salt": athion::salt(4), "kdf": athion::issued_kdf(), "authKey": key("riley") });
    // A token Athion doesn't take.
    let (status, body) = post(&server, "first", Some(&token), first(athion::token_hash("another"))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::GONE, json!("invalid")));

    let (status, body) = post(&server, "first", Some(&token), first(athion::token_hash("the-token"))).await;
    assert_eq!((status, body), (StatusCode::OK, json!({})));
    // Athion is told whose token it is: the session's own account.
    let mut sent = first(athion::token_hash("the-token"));
    sent["email"] = json!("riley@test.com");
    assert_eq!(athion.requests().last().cloned().unwrap(), ("first-password".to_string(), sent));
    assert_eq!(athion.account("riley@test.com").auth_key, Some(key("riley")));
    // Once.
    let (status, body) = post(&server, "first", Some(&token), first(athion::token_hash("the-token"))).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::CONFLICT, json!("has_password")));
    // And Riley signs in with it.
    assert_eq!(post(&server, "login", None, sign_in("riley", &key("riley"))).await.0, StatusCode::OK);

    // The token itself (not its hash), and parameters no client takes, never reach Athion.
    let asked = athion.requests().len();
    let mut weak = first(athion::token_hash("the-token"));
    weak["kdf"] = json!({ "alg": "argon2id", "m": 1024, "t": 1, "p": 1 });
    for bad in [first("the-token".into()), first(athion::token_hash("the-token").to_uppercase()), weak] {
        assert_eq!(post(&server, "first", Some(&token), bad.clone()).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(athion.requests().len(), asked);
}

/// A session asks about its password token only so often (setup_code.rs, ASKS_PER_MINUTE: 10 a
/// minute), whether it checks it or uses it.
#[tokio::test]
async fn a_session_uses_its_password_token_only_so_often() {
    let (server, pool, athion) = setup_with(vec![riley()], common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "riley").await;
    let guess = json!({ "passwordToken": athion::token_hash("guess"), "salt": athion::salt(4), "kdf": athion::issued_kdf(), "authKey": key("riley") });
    for _ in 0..10 {
        assert_eq!(post(&server, "first", Some(&token), guess.clone()).await.0, StatusCode::GONE);
    }
    let (status, body) = post(&server, "first", Some(&token), guess).await;
    assert_eq!((status, body["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    let check = server
        .post("/api/auth/setup-code/password")
        .authorization_bearer(token.clone())
        .json(&json!({ "passwordToken": athion::token_hash("the-token") }))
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
        (
            "change",
            json!({ "oldAuthKey": key("alice"), "salt": athion::salt(1), "kdf": athion::issued_kdf(), "authKey": key("x"), "dmVault": athion::dm_vault(2) }),
        ),
        ("first", json!({ "passwordToken": athion::token_hash("t"), "salt": athion::salt(1), "kdf": athion::issued_kdf(), "authKey": key("x") })),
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
    let new_password = json!({
        "oldAuthKey": key("alice"), "salt": athion::salt(3), "kdf": athion::issued_kdf(),
        "authKey": key("alice-new"), "dmVault": athion::dm_vault(3),
    });
    // The kdf with a password field in it isn't a kdf: refused, and sent nowhere.
    assert_eq!(post(&server, "change", Some(&alice), careless(new_password.clone())).await.0, StatusCode::BAD_REQUEST);
    let mut new_password = new_password;
    new_password["password"] = json!(PASSWORD);
    new_password["newPassword"] = json!(PASSWORD);
    assert_eq!(post(&server, "change", Some(&alice), new_password).await.0, StatusCode::OK);
    let (_, riley) = common::create_test_user(&pool, "riley").await;
    let mut first = json!({ "passwordToken": athion::token_hash("the-token"), "salt": athion::salt(4), "kdf": athion::issued_kdf(), "authKey": key("riley") });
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
            ("confirm".to_string(), fields(&["authKey", "email"])),
            ("vault".to_string(), fields(&["authKey", "dmVault", "email", "epoch"])),
            ("password".to_string(), fields(&["authKey", "dmVault", "email", "kdf", "oldAuthKey", "salt"])),
            ("first-password".to_string(), fields(&["authKey", "email", "kdf", "passwordToken", "salt"])),
        ]
    );

    // And the fake does catch one: a request with a password, straight to it.
    let leaked = reqwest::Client::new()
        .post(format!("{}/api/auth/flux/confirm", athion.url))
        .bearer_auth(common::ATHION_APP_SECRET)
        .json(&json!({ "email": "bob@test.com", "authKey": key("bob"), "vault": { "oldPassword": "x" } }))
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
    let (_, alice) = common::create_test_user(&pool, "alice").await;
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

/// A reset by email bumps the epoch and clears the vault at Athion. Within the time an answer is
/// kept the app hears the kept one, after it Athion's new one; each user's answer is their own.
#[tokio::test]
async fn the_vault_status_shows_a_reset_once_the_kept_answer_is_old() {
    let config = Config { vault_status_fresh: Duration::from_millis(300), ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice(), Account::new("bob")], config).await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(vault_status(&server, Some(&alice)).await.1, json!({ "epoch": 2, "vault": true }));
    athion.reset_by_email("alice@test.com", "alice-reset");
    assert_eq!(vault_status(&server, Some(&alice)).await.1, json!({ "epoch": 2, "vault": true }));
    assert_eq!(vault_status(&server, Some(&bob)).await.1, json!({ "epoch": 0, "vault": false }));
    assert_eq!(athion.asked("vault-status"), 2);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(vault_status(&server, Some(&alice)).await.1, json!({ "epoch": 3, "vault": false }));
    assert_eq!(athion.asked("vault-status"), 3);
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
async fn the_vault_status_needs_a_session_and_an_account_athion_knows() {
    let (server, pool, athion) = setup().await;
    assert_eq!(vault_status(&server, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(vault_status(&server, Some("not-a-session")).await.0, StatusCode::UNAUTHORIZED);
    assert!(athion.requests().is_empty());
    // Carol has a Flux account Athion doesn't know: Athion's 404, kept as any answer is.
    let (_, carol) = common::create_test_user(&pool, "carol").await;
    for _ in 0..2 {
        let (status, body) = vault_status(&server, Some(&carol)).await;
        assert_eq!((status, body["reason"].clone()), (StatusCode::NOT_FOUND, json!("unknown")));
    }
    assert_eq!(athion.asked("vault-status"), 1);
}

#[tokio::test]
async fn the_vault_status_needs_the_app_secret_and_an_answer_as_agreed() {
    let no_secret = Config { athion_app_secret: None, ..common::test_config() };
    let (server, pool, athion) = setup_with(vec![alice()], no_secret).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    assert_eq!(vault_status(&server, Some(&token)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(athion.requests().is_empty());

    let wrong = Config { athion_app_secret: Some("not-the-secret-0123456789abcdef0123".into()), ..common::test_config() };
    let (server, pool, _athion) = setup_with(vec![alice()], wrong).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    assert_eq!(vault_status(&server, Some(&token)).await.0, StatusCode::BAD_GATEWAY);

    let (server, pool, athion) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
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
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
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
