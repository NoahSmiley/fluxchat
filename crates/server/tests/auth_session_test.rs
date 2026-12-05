mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::setup;
use flux_server::{config::Config, routes};
use serde_json::json;

#[tokio::test]
async fn test_signup_signs_in_and_reuses_the_account() {
    let (server, _pool) = setup().await;

    let first: serde_json::Value = server
        .post("/api/auth/test-signup")
        .json(&json!({ "email": " Alice@Test.com ", "username": "alice" }))
        .await
        .json();
    assert_eq!(first["user"]["email"], "alice@test.com");
    let token = first["token"].as_str().unwrap();
    let session: serde_json::Value = server
        .get("/api/auth/get-session")
        .authorization_bearer(token)
        .await
        .json();
    assert_eq!(session["user"]["username"], "alice");

    let again: serde_json::Value = server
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
        let server =
            TestServer::new(routes::build_router(common::test_state(pool, config))).unwrap();
        server
            .post("/api/auth/test-signup")
            .json(&json!({ "email": "a@b.c", "username": "ab" }))
            .await
            .assert_status(StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn sign_out_deletes_session() {
    let (server, pool) = setup().await;

    let (_, token) = common::create_test_user(&pool, "alice").await;

    // Sign out
    let res = server
        .post("/api/auth/sign-out")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();

    // Session should be deleted — get-session should return null
    let res = server
        .get("/api/auth/get-session")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body.is_null());
}

#[tokio::test]
async fn get_session_with_valid_token() {
    let (server, pool) = setup().await;

    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/auth/get-session")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["user"]["username"], "alice");
}

/// The session carries the profile header, so Settings shows it from the start and not only
/// after a header is uploaded in that session.
#[tokio::test]
async fn get_session_includes_the_profile_header() {
    const HEADER: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let (server, pool) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let session = || async {
        server
            .get("/api/auth/get-session")
            .authorization_bearer(&token)
            .await
            .json::<serde_json::Value>()
    };

    let body = session().await;
    assert!(body["user"]
        .get("bannerCss")
        .is_some_and(serde_json::Value::is_null));

    let profile: serde_json::Value = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "bannerCss": HEADER }))
        .await
        .json();
    assert!(profile["bannerCss"].is_string());
    assert_eq!(session().await["user"]["bannerCss"], profile["bannerCss"]);
}

#[tokio::test]
async fn get_session_with_missing_token_returns_null() {
    let (server, _pool) = setup().await;

    let res = server.get("/api/auth/get-session").await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body.is_null());
}

#[tokio::test]
async fn get_session_with_expired_token_returns_null() {
    let (server, pool) = setup().await;

    let user_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query(
        r#"INSERT INTO "user" (id, name, username, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)"#,
    )
    .bind(&user_id).bind("alice").bind("alice").bind("alice@test.com").bind(&now).bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    // Create an expired session
    let token = uuid::Uuid::new_v4().to_string();
    let expired = (chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "session" (id, userId, token, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&user_id)
    .bind(&token)
    .bind(&expired)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    let res = server
        .get("/api/auth/get-session")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body.is_null());
}
