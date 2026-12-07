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

/// Athion's app sign-in API, with the approval in the test's hands. Codes asked for with a
/// re-auth action are echoed as such; until `approve` names an email they are pending; then they
/// complete, signed in as that email, and say the password was entered if `with_password`.
#[derive(Clone, Default)]
struct Athion {
    approved_by: Arc<Mutex<Option<(String, bool)>>>,
    actions: Arc<Mutex<Vec<String>>>,
    /// An Athion from before re-auth codes: it ignores the request and echoes nothing.
    old: bool,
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
                post(move |body: Option<Json<Value>>| {
                    let action = body.and_then(|Json(b)| b["reauth"]["action"].as_str().map(str::to_string));
                    if let Some(action) = &action {
                        initiate.actions.lock().unwrap().push(action.clone());
                    }
                    let echo = action.filter(|_| !initiate.old).map(|a| json!({ "action": a }));
                    async move {
                        let mut code = json!({ "code": "c0de", "expiresAt": "2030-01-01T00:00:00Z" });
                        if let Some(echo) = echo {
                            code["reauth"] = echo;
                        }
                        Json(code)
                    }
                }),
            )
            .route(
                "/api/auth/ide/poll",
                post(move || {
                    let approved = poll.approved_by.lock().unwrap().clone();
                    async move {
                        match approved {
                            Some((_, true)) => Json(json!({
                                "status": "complete", "token": ATHION_TOKEN,
                                "reauthenticated": true, "reauthenticatedAt": "2026-12-07T00:00:00Z",
                            })),
                            Some((_, false)) => Json(json!({ "status": "complete", "token": ATHION_TOKEN })),
                            None => Json(json!({ "status": "pending" })),
                        }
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
    assert_eq!(athion.actions.lock().unwrap().clone(), ["set up your encryption key"]);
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
    assert_eq!(athion.actions.lock().unwrap().clone(), ["start over with a new encryption key"]);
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
