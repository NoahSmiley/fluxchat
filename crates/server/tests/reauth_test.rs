//! A DM key change needs a fresh Athion approval (crates/server/src/reauth.rs): the app names the
//! change (removing which computer, or starting over, and the new key), Athion asks the person for
//! their password, and the same Athion account approving gives a grant good for that one change,
//! by that session, once, for a few minutes.

mod common;

use axum::{
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use axum_test::TestServer;
use flux_server::config::Config;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const ATHION_TOKEN: &str = "athion-token";

/// Athion's app sign-in API, with the approval in the test's hands. A re-auth code is made
/// only for Flux's server (its app secret) and for an action on Flux's list, and is echoed as
/// such; it answers polls only to that secret. Until `approve` names an email codes are pending;
/// then they complete, signed in as that email, and say the password was entered if
/// `with_password`. Sign-in codes are `c0de`, re-auth codes `reauth-c0de`.
#[derive(Clone, Default)]
struct Athion {
    approved_by: Arc<Mutex<Option<(String, bool)>>>,
    actions: Arc<Mutex<Vec<String>>>,
    /// For each sign-in asked for, whether it carried Flux's app secret.
    sign_ins: Arc<Mutex<Vec<bool>>>,
    /// An Athion from before re-auth codes: it ignores the request and echoes nothing.
    old: bool,
}

const FLUX_ACTIONS: [&str; 3] = ["setup", "start-over", "remove"];

/// Whether a request to the fake Athion carries Flux's app secret.
fn from_flux(headers: &HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok())
        == Some(&format!("Bearer {}", common::ATHION_APP_SECRET))
}

impl Athion {
    fn approve(&self, email: &str, with_password: bool) {
        *self.approved_by.lock().unwrap() = Some((email.to_string(), with_password));
    }

    async fn serve(&self) -> String {
        let (initiate, poll, me) = (self.clone(), self.clone(), self.clone());
        let app = Router::new()
            .route(
                "/api/auth/ide/initiate",
                post(move |headers: HeaderMap, body: Option<Json<Value>>| {
                    let reauth = body.map(|Json(b)| b["reauth"].clone()).filter(|r| !r.is_null() && !initiate.old);
                    if reauth.is_none() {
                        initiate.sign_ins.lock().unwrap().push(from_flux(&headers));
                    }
                    let answer = match reauth {
                        None => Ok(json!({ "code": "c0de", "expiresAt": "2030-01-01T00:00:00Z" })),
                        Some(_) if !from_flux(&headers) => Err(StatusCode::UNAUTHORIZED),
                        Some(r) if r["app"] != "flux" || !FLUX_ACTIONS.iter().any(|a| r["action"] == *a) => Err(StatusCode::BAD_REQUEST),
                        Some(r) => {
                            initiate.actions.lock().unwrap().push(r["action"].as_str().unwrap().to_string());
                            Ok(json!({
                                "code": "reauth-c0de", "expiresAt": "2030-01-01T00:00:00Z",
                                "reauth": { "app": "flux", "action": r["action"] },
                            }))
                        }
                    };
                    async move { answer.map(Json) }
                }),
            )
            .route(
                "/api/auth/ide/poll",
                post(move |headers: HeaderMap, Json(body): Json<Value>| {
                    let approved = poll.approved_by.lock().unwrap().clone();
                    let reauth = body["code"].as_str().is_some_and(|c| c.starts_with("reauth-"));
                    async move {
                        if reauth && !from_flux(&headers) {
                            return (StatusCode::FORBIDDEN, Json(json!({ "status": "forbidden", "kind": "reauth" })));
                        }
                        let mut answer = match approved {
                            Some((_, true)) if reauth => json!({
                                "status": "complete", "token": ATHION_TOKEN,
                                "reauthenticated": true, "reauthenticatedAt": "2026-12-07T00:00:00Z",
                            }),
                            Some(_) => json!({ "status": "complete", "token": ATHION_TOKEN }),
                            None => json!({ "status": "pending" }),
                        };
                        if reauth {
                            answer["kind"] = json!("reauth");
                        }
                        (StatusCode::OK, Json(answer))
                    }
                }),
            )
            .route(
                "/api/auth/ide/me",
                get(move |headers: HeaderMap| {
                    let email = me.approved_by.lock().unwrap().clone().map(|(e, _)| e);
                    async move {
                        let authorized = headers.get("authorization").and_then(|v| v.to_str().ok())
                            == Some(&format!("Bearer {ATHION_TOKEN}"));
                        match email {
                            Some(email) if authorized => Ok(Json(json!({ "email": email, "displayName": "Someone" }))),
                            _ => Err(StatusCode::UNAUTHORIZED),
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }
}

async fn setup(athion: &Athion, config: Config) -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    let config = Config {
        athion_url: athion.serve().await,
        ..config
    };
    (common::serve(pool.clone(), config), pool)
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

/// Starts the approval for the change `body` is, then asks for the grant: Athion's status until
/// the person has approved.
async fn reauth(server: &TestServer, token: &str, body: &Value) -> (StatusCode, Value) {
    let started = server
        .post("/api/auth/sso/reauth/start")
        .authorization_bearer(token)
        .json(&common::binding_for(body))
        .await;
    if started.status_code() != StatusCode::OK {
        return (started.status_code(), started.json());
    }
    let code = started.json::<Value>()["code"].clone();
    let res = server
        .post("/api/auth/sso/reauth")
        .authorization_bearer(token)
        .json(&json!({ "code": code }))
        .await;
    (res.status_code(), res.json())
}

/// Sets the account up with `key`, with the approval setting up needs (here a test deployment's).
async fn set_up_with(server: &TestServer, token: &str, key: &str) {
    let grant = common::grant_for(server, token, &backup(0, key)).await;
    assert_eq!(put(server, token, &backup(0, key), Some(&grant)).await.0, StatusCode::OK);
}

/// A user whose account is set up with key `a1` (version 1).
async fn set_up(server: &TestServer, pool: &sqlx::SqlitePool) -> String {
    let (_, token) = common::create_test_user(pool, "alice").await;
    set_up_with(server, &token, "a1").await;
    token
}

/// Setting up fixes the key contacts warn about from then on, so it needs the approval too; a
/// stolen session can't set an account up with a key of its own.
#[tokio::test]
async fn setting_up_needs_the_approval_too() {
    let athion = Athion::default();
    athion.approve("alice@test.com", true);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let (status, body) = put(&server, &token, &backup(0, "a1"), None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    // An approval to set up with another key isn't one for this key.
    let other = reauth(&server, &token, &backup(0, "a2")).await.1["grant"].as_str().unwrap().to_string();
    assert_eq!(put(&server, &token, &backup(0, "a1"), Some(&other)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(athion.actions.lock().unwrap().clone(), ["setup"]);
    let grant = reauth(&server, &token, &backup(0, "a1")).await.1["grant"].as_str().unwrap().to_string();
    assert_eq!(put(&server, &token, &backup(0, "a1"), Some(&grant)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_key_change_needs_the_password_in_a_fresh_athion_approval() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    // A later version with the same key needs none.
    assert_eq!(put(&server, &token, &backup(1, "a1"), None).await.0, StatusCode::OK);

    // A new key is refused without a fresh approval.
    let (status, body) = put(&server, &token, &start_over(2, "a2"), None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    assert_eq!(put(&server, &token, &start_over(2, "a2"), Some("made-up")).await.0, StatusCode::FORBIDDEN);

    // While the person hasn't approved, the status passes through; Athion is asked to name the change.
    let (status, body) = reauth(&server, &token, &start_over(2, "a2")).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "status": "pending" })));
    assert_eq!(athion.actions.lock().unwrap().clone(), ["start-over"]);
    athion.approve("Alice@Test.com ", true);
    let (status, body) = reauth(&server, &token, &start_over(2, "a2")).await;
    assert_eq!((status, body["status"].clone()), (StatusCode::OK, json!("complete")));
    let grant = body["grant"].as_str().unwrap().to_string();

    assert_eq!(put(&server, &token, &start_over(2, "a2"), Some(&grant)).await.0, StatusCode::OK);
    // One key change per approval.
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
    let athion = Athion::default();
    athion.approve("alice@test.com", true);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    let mut remove_laptop = backup(1, "a2");
    remove_laptop["removeDevices"] = json!(["laptop"]);
    let grant = reauth(&server, &token, &remove_laptop).await.1["grant"].as_str().unwrap().to_string();
    let mut remove_mac = backup(1, "a2");
    remove_mac["removeDevices"] = json!(["mac"]);
    let mut other_key = remove_laptop.clone();
    other_key["publicKey"] = json!(k("a3"));
    for wrong in [remove_mac, other_key, start_over(1, "a2")] {
        assert_eq!(put(&server, &token, &wrong, Some(&grant)).await.0, StatusCode::FORBIDDEN, "{wrong}");
    }
    assert_eq!(put(&server, &token, &remove_laptop, Some(&grant)).await.0, StatusCode::OK);
}

/// One click in a signed-in browser isn't enough: Athion must say it asked for the password. And
/// an Athion that can't ask for it can't confirm anything.
#[tokio::test]
async fn an_approval_without_the_password_is_no_approval() {
    let athion = Athion::default();
    athion.approve("alice@test.com", false);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    let (status, body) = reauth(&server, &token, &start_over(1, "a2")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body.get("grant").is_none());

    let old = Athion { old: true, ..Athion::default() };
    old.approve("alice@test.com", true);
    let (server, pool) = setup(&old, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    let (status, _) = reauth(&server, &token, &start_over(1, "a2")).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

/// Only Flux's server can have Athion ask for the password: it shows its app secret, and names
/// the change by its id on Athion's list. Without the secret, or with one Athion doesn't take,
/// no approval starts.
#[tokio::test]
async fn only_this_server_with_its_app_secret_starts_an_approval() {
    let athion = Athion::default();
    athion.approve("alice@test.com", true);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    let mut removal = backup(1, "a2");
    removal["removeDevices"] = json!(["laptop"]);
    let (status, body) = reauth(&server, &token, &removal).await;
    assert_eq!((status, body["status"].clone()), (StatusCode::OK, json!("complete")));
    assert_eq!(athion.actions.lock().unwrap().clone(), ["remove"]);

    let config = Config { athion_app_secret: None, ..common::test_config() };
    let (server, pool) = setup(&athion, config).await;
    let token = set_up(&server, &pool).await;
    assert_eq!(reauth(&server, &token, &removal).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let config = Config { athion_app_secret: Some("not-the-secret".into()), ..common::test_config() };
    let (server, pool) = setup(&athion, config).await;
    let token = set_up(&server, &pool).await;
    assert_eq!(reauth(&server, &token, &removal).await.0, StatusCode::BAD_GATEWAY);
    assert_eq!(athion.actions.lock().unwrap().len(), 1);
}

/// Every sign-in comes from this one server: it asks with its app secret when it has one, so
/// Athion counts them against Flux, not against the server's address. Without one, as before.
#[tokio::test]
async fn sign_ins_are_asked_for_with_the_app_secret() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    server.post("/api/auth/sso/initiate").await.assert_status_ok();
    let config = Config { athion_app_secret: None, ..common::test_config() };
    let (server, _) = setup(&athion, config).await;
    server.post("/api/auth/sso/initiate").await.assert_status_ok();
    assert_eq!(athion.sign_ins.lock().unwrap().clone(), [true, false]);
}

/// Starting sign-ins is limited per address and starting approvals per user, so a flood of
/// anonymous sign-ins can't use up what Athion lets Flux's server start, nor hold off a removal.
#[tokio::test]
async fn sign_ins_are_limited_per_address_and_approvals_per_user() {
    let athion = Athion::default();
    let config = Config { sign_in_starts_per_minute: 3, approval_starts_per_minute: 2, ..common::test_config() };
    let (server, pool) = setup(&athion, config).await;
    let start = |from: &'static str| server.post("/api/auth/sso/initiate").add_header("x-forwarded-for", from);
    for _ in 0..3 {
        start("198.51.100.1").await.assert_status_ok();
    }
    start("198.51.100.1").await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    start("198.51.100.2").await.assert_status_ok();

    let alice = set_up(&server, &pool).await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let approve = |token: String| {
        let body = common::binding_for(&start_over(1, "a2"));
        server.post("/api/auth/sso/reauth/start").authorization_bearer(token).json(&body)
    };
    for _ in 0..2 {
        approve(alice.clone()).await.assert_status_ok();
    }
    approve(alice.clone()).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    approve(bob.clone()).await.assert_status_ok();
}

/// Approvals are counted per computer of the account, and per other session and all of those
/// together; the user's ceiling holds back everything but each computer's first starts in a minute.
#[tokio::test]
async fn approvals_count_per_computer_and_other_sessions_together() {
    let athion = Athion::default();
    let config = Config {
        approval_starts_per_minute: 2,
        approval_starts_by_others_per_minute: 3,
        approval_starts_per_user_per_minute: 3,
        approval_starts_reserved_per_minute: 1,
        ..common::test_config()
    };
    let (server, pool) = setup(&athion, config).await;
    // Set up with the backup key sealed for the Mac: its session is one of the account's computers.
    let (_, mac) = common::create_test_user(&pool, "alice").await;
    let mut first = backup(0, "a1");
    first["deviceKeys"] = json!({ "test-computer": "c2VhbGVk" });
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
    let start = |token: &String| {
        server
            .post("/api/auth/sso/reauth/start")
            .authorization_bearer(token.clone())
            .json(&common::binding_for(&start_over(1, "a2")))
    };
    // Each other session has its own budget, and all of them one together.
    start(&s1).await.assert_status_ok();
    start(&s1).await.assert_status_ok();
    start(&s1).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    start(&s2).await.assert_status_ok();
    start(&s2).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // The user's ceiling is full; the Mac's first start goes all the same, its second doesn't.
    start(&mac).await.assert_status_ok();
    start(&mac).await.assert_status(StatusCode::TOO_MANY_REQUESTS);
}

/// A code that confirms a key change never signs anyone in: not one this server started (its
/// address is in the page the person opened), and not one Athion says is a re-auth code.
#[tokio::test]
async fn a_reauth_code_never_signs_in() {
    let athion = Athion::default();
    athion.approve("alice@test.com", true);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = set_up(&server, &pool).await;
    let started: Value = server
        .post("/api/auth/sso/reauth/start")
        .authorization_bearer(&token)
        .json(&common::binding_for(&start_over(1, "a2")))
        .await
        .json();
    for code in [started["code"].clone(), json!("reauth-made-elsewhere")] {
        let res = server.post("/api/auth/sso/poll").json(&json!({ "code": code })).await;
        assert_eq!(res.status_code(), StatusCode::FORBIDDEN, "{code}");
        assert!(res.json::<Value>().get("token").is_none());
    }
    // A sign-in code still signs in.
    let signed_in: Value = server.post("/api/auth/sso/initiate").await.json();
    let res = server.post("/api/auth/sso/poll").json(&json!({ "code": signed_in["code"] })).await;
    assert_eq!(res.status_code(), StatusCode::OK);
    assert!(res.json::<Value>()["token"].is_string());
}

/// Only an approval this session started gives a grant: not a sign-in code, not another session's.
#[tokio::test]
async fn only_an_approval_started_by_the_session_gives_a_grant() {
    let athion = Athion::default();
    athion.approve("alice@test.com", true);
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let other_session = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    let signed_in: Value = server.post("/api/auth/sso/initiate").await.json();
    let res = server
        .post("/api/auth/sso/reauth")
        .authorization_bearer(&token)
        .json(&json!({ "code": signed_in["code"] }))
        .await;
    assert_eq!(res.status_code(), StatusCode::BAD_REQUEST);
    let started: Value = server
        .post("/api/auth/sso/reauth/start")
        .authorization_bearer(&token)
        .json(&common::binding_for(&start_over(1, "a2")))
        .await
        .json();
    let res = server
        .post("/api/auth/sso/reauth")
        .authorization_bearer(&other_session)
        .json(&json!({ "code": started["code"] }))
        .await;
    assert_eq!(res.status_code(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn another_athion_account_approving_gets_nothing() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    athion.approve("mallory@test.com", true);
    let (status, body) = reauth(&server, &token, &start_over(1, "a2")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body.get("grant").is_none());
    // Not signed in to Flux, nothing at all.
    server
        .post("/api/auth/sso/reauth")
        .json(&json!({ "code": "c0de" }))
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_grant_is_for_the_session_that_asked_and_expires() {
    let athion = Athion::default();
    let config = Config {
        reauth_window: Duration::from_millis(400),
        ..common::test_config()
    };
    let (server, pool) = setup(&athion, config).await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    // A second session of the same account: say, a copy of a stolen token's session would be
    // the same session, but any other session isn't.
    let other_session = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    for t in [&token, &bob] {
        set_up_with(&server, t, "old").await;
    }
    athion.approve("alice@test.com", true);
    let grant = reauth(&server, &token, &start_over(1, "new")).await.1["grant"].as_str().unwrap().to_string();

    assert_eq!(put(&server, &other_session, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &bob, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(put(&server, &token, &start_over(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn only_test_deployments_skip_athion() {
    let athion = Athion::default();
    let config = Config {
        auth_secret: "a-real-secret".into(),
        ..common::test_config()
    };
    let (server, pool) = setup(&athion, config).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    server
        .post("/api/auth/test-reauth")
        .authorization_bearer(&token)
        .json(&common::binding_for(&start_over(1, "a2")))
        .await
        .assert_status(StatusCode::NOT_FOUND);
}

/// Review 5 (R5-2). Approvals are counted per user, every session of the user together, and a
/// start counts whatever becomes of it. So a session the person doesn't hold (the stolen laptop's,
/// before it is removed, or a fresh one-click sign-in from its browser) that starts an approval
/// now and then keeps the count full, and the person's own computer can never start the approval
/// that removes the laptop. Fails today: Alice's start is answered 429.
#[tokio::test]
async fn review5_a_stolen_session_cant_hold_off_the_approval_that_removes_it() {
    let athion = Athion::default();
    // The limit as deployed (config.rs).
    let per_minute = Config::default().approval_starts_per_minute;
    let config = Config { approval_starts_per_minute: per_minute, ..common::test_config() };
    let (server, pool) = setup(&athion, config).await;
    let mac = set_up(&server, &pool).await;
    let alice: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'alice'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    let thief = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    let start = |token: &String, body: &Value| {
        server
            .post("/api/auth/sso/reauth/start")
            .authorization_bearer(token.clone())
            .json(&common::binding_for(body))
    };
    // The thief starts approvals it never finishes, a few a minute.
    for _ in 0..per_minute {
        start(&thief, &start_over(1, "a2")).await.assert_status_ok();
    }
    // On her Mac, Alice starts the approval to remove the stolen laptop.
    let mut remove_laptop = backup(1, "a3");
    remove_laptop["removeDevices"] = json!(["laptop"]);
    let answer = start(&mac, &remove_laptop).await;
    assert_eq!(
        (answer.status_code(), answer.text()),
        (StatusCode::OK, answer.text()),
        "Alice's own approval to remove the laptop is refused"
    );
}
