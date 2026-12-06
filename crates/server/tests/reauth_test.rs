//! A DM key change needs a fresh Athion approval (crates/server/src/reauth.rs): the same code
//! flow as signing in, approved by the same Athion account, gives a grant good for one key
//! change by that session, for a few minutes.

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

/// Athion's IDE sign-in API, with the approval in the test's hands: until `approve` names an
/// email, codes are pending; then they complete, signed in as that email.
#[derive(Clone, Default)]
struct Athion {
    approved_by: Arc<Mutex<Option<String>>>,
}

impl Athion {
    fn approve(&self, email: &str) {
        *self.approved_by.lock().unwrap() = Some(email.to_string());
    }

    async fn serve(&self) -> String {
        let poll = self.clone();
        let me = self.clone();
        let app = Router::new()
            .route(
                "/api/auth/ide/initiate",
                post(|| async { Json(json!({ "code": "c0de", "expiresAt": "2030-01-01T00:00:00Z" })) }),
            )
            .route(
                "/api/auth/ide/poll",
                post(move || {
                    let approved = poll.approved_by.lock().unwrap().is_some();
                    async move {
                        if approved {
                            Json(json!({ "status": "complete", "token": ATHION_TOKEN }))
                        } else {
                            Json(json!({ "status": "pending" }))
                        }
                    }
                }),
            )
            .route(
                "/api/auth/ide/me",
                get(move |headers: HeaderMap| {
                    let email = me.approved_by.lock().unwrap().clone();
                    async move {
                        let authorized = headers.get("authorization").and_then(|v| v.to_str().ok())
                            == Some(&format!("Bearer {ATHION_TOKEN}"));
                        match email {
                            Some(email) if authorized => {
                                Ok(Json(json!({ "email": email, "displayName": "Someone" })))
                            }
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
    json!({
        "expectedVersion": expected, "publicKey": k(key), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": format!("ring-for-{key}"), "pastPublicKeys": [],
    })
}

async fn put(server: &TestServer, token: &str, body: &Value, grant: Option<&str>) -> (StatusCode, Value) {
    let mut req = server.put("/api/users/me/dm-key-backup").authorization_bearer(token);
    if let Some(grant) = grant {
        req = req.add_header("x-flux-reauth", grant.to_string());
    }
    let res = req.json(body).await;
    (res.status_code(), res.json())
}

/// Runs the approval: initiate, then reauth until Athion says it's done.
async fn reauth(server: &TestServer, token: &str) -> (StatusCode, Value) {
    let code: Value = server.post("/api/auth/sso/initiate").await.json();
    let res = server
        .post("/api/auth/sso/reauth")
        .authorization_bearer(token)
        .json(&json!({ "code": code["code"] }))
        .await;
    (res.status_code(), res.json())
}

#[tokio::test]
async fn a_key_change_needs_a_fresh_approval_from_the_same_athion_account() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    server
        .put("/api/users/me/public-key")
        .authorization_bearer(&token)
        .json(&json!({ "publicKey": k("a0") }))
        .await
        .assert_status(StatusCode::NO_CONTENT);

    // Setting up needs no approval, even when it keeps another of the person's computers' 0.6
    // keys: until then any of their installs may replace the key. Nor does a later version with
    // the same key.
    assert_eq!(put(&server, &token, &backup(0, "a1"), None).await.0, StatusCode::OK);
    assert_eq!(put(&server, &token, &backup(1, "a1"), None).await.0, StatusCode::OK);

    // A new key (starting over, removing a computer) is refused without a fresh approval.
    let (status, body) = put(&server, &token, &backup(2, "a2"), None).await;
    assert_eq!((status, body["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
    assert_eq!(put(&server, &token, &backup(2, "a2"), Some("made-up")).await.0, StatusCode::FORBIDDEN);

    // While the person hasn't approved, the status passes through.
    let (status, body) = reauth(&server, &token).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "status": "pending" })));
    athion.approve("Alice@Test.com ");
    let (status, body) = reauth(&server, &token).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "complete");
    let grant = body["grant"].as_str().unwrap().to_string();

    assert_eq!(put(&server, &token, &backup(2, "a2"), Some(&grant)).await.0, StatusCode::OK);
    // One key change per approval.
    let (status, _) = put(&server, &token, &backup(3, "a3"), Some(&grant)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let current: Option<String> = sqlx::query_scalar(r#"SELECT public_key FROM "user""#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(current, Some(k("a2")));
}

#[tokio::test]
async fn another_athion_account_approving_gets_nothing() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    athion.approve("mallory@test.com");
    let (status, body) = reauth(&server, &token).await;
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
        server
            .put("/api/users/me/public-key")
            .authorization_bearer(t)
            .json(&json!({ "publicKey": k("old") }))
            .await
            .assert_status(StatusCode::NO_CONTENT);
        assert_eq!(put(&server, t, &backup(0, "old"), None).await.0, StatusCode::OK);
    }
    athion.approve("alice@test.com");
    let grant = reauth(&server, &token).await.1["grant"].as_str().unwrap().to_string();

    assert_eq!(put(&server, &other_session, &backup(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &bob, &backup(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(put(&server, &token, &backup(1, "new"), Some(&grant)).await.0, StatusCode::FORBIDDEN);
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
        .await
        .assert_status(StatusCode::NOT_FOUND);
}
