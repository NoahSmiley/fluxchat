mod common;

use axum::http::StatusCode;
use common::setup;
use flux_server::config::Config;
use serde_json::{json, Value};

#[tokio::test]
async fn test_signup_signs_in_and_reuses_the_account() {
    let (server, _pool) = setup().await;

    let first: Value = server
        .post("/api/auth/test-signup")
        .json(&json!({ "email": " Alice@Test.com ", "username": "alice" }))
        .await
        .json();
    assert_eq!(first["user"]["email"], "alice@test.com");
    let token = first["token"].as_str().unwrap();
    let session: Value = server
        .get("/api/auth/get-session")
        .authorization_bearer(token)
        .await
        .json();
    assert_eq!(session["user"]["username"], "alice");

    let again: Value = server
        .post("/api/auth/test-signup")
        .json(&json!({ "email": "alice@test.com", "username": "ignored" }))
        .await
        .json();
    assert_eq!(again["user"]["id"], first["user"]["id"]);
}

/// The endpoint signs anyone in as any email, so a production secret must
/// never enable it, including random ones that happen to contain "e2e".
#[tokio::test]
async fn test_signup_is_off_unless_the_secret_marks_a_test_deployment() {
    for secret in [
        "3fa9e2e0c47d81b5",
        "my-test-key",
        "change-me-to-a-random-string",
    ] {
        let pool = common::setup_test_db().await;
        let config = Config {
            auth_secret: secret.into(),
            ..common::test_config()
        };
        common::serve(pool, config)
            .post("/api/auth/test-signup")
            .json(&json!({ "email": "a@b.c", "username": "ab" }))
            .await
            .assert_status(StatusCode::NOT_FOUND);
    }
}

/// Clients probe whether they are signed in with get-session: `null`, not a 401, without a
/// session that is valid (none, signed out, or expired).
#[tokio::test]
async fn get_session_is_null_without_a_valid_session() {
    let (server, pool) = setup().await;
    let session = |token: Option<String>| {
        let request = server.get("/api/auth/get-session");
        let request = match token {
            Some(token) => request.authorization_bearer(token),
            None => request,
        };
        async move {
            let res = request.await;
            res.assert_status_ok();
            res.json::<Value>()
        }
    };
    assert!(session(None).await.is_null());

    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    server
        .post("/api/auth/sign-out")
        .authorization_bearer(&token)
        .await
        .assert_status_ok();
    assert!(session(Some(token)).await.is_null());

    let token = flux_server::auth::create_session(&pool, &user_id)
        .await
        .unwrap();
    assert_eq!(session(Some(token.clone())).await["user"]["id"], user_id);
    let yesterday = (chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339();
    sqlx::query(r#"UPDATE "session" SET expiresAt = ? WHERE token = ?"#)
        .bind(yesterday)
        .bind(&token)
        .execute(&pool)
        .await
        .unwrap();
    assert!(session(Some(token)).await.is_null());
}
