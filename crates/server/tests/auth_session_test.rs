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

/// A session's expiry and when it was last written.
async fn session_times(pool: &sqlx::SqlitePool, token: &str) -> (String, String) {
    sqlx::query_as(r#"SELECT expiresAt, updatedAt FROM "session" WHERE token = ?"#)
        .bind(token)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Sets when the session ends, and marks it as last written long ago.
async fn expire_at(pool: &sqlx::SqlitePool, token: &str, at: chrono::DateTime<chrono::Utc>) {
    sqlx::query(r#"UPDATE "session" SET expiresAt = ?, updatedAt = 'long ago' WHERE token = ?"#)
        .bind(at.to_rfc3339())
        .bind(token)
        .execute(pool)
        .await
        .unwrap();
}

/// Whether `expires_at` is 30 days from now, to the minute.
fn thirty_days_out(expires_at: &str) -> bool {
    let expires_at = chrono::DateTime::parse_from_rfc3339(expires_at).unwrap();
    let wanted = chrono::Utc::now() + chrono::Duration::days(30);
    (wanted - expires_at.to_utc()).num_seconds().abs() < 60
}

/// A session in use slides: with less than 29 days left, a request extends it to 30 days from
/// now, over REST and when the gateway signs in.
#[tokio::test]
async fn a_session_in_use_is_extended_once_it_is_due() {
    let (server, pool) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    expire_at(&pool, &token, chrono::Utc::now() + chrono::Duration::days(28)).await;

    server
        .get("/api/servers")
        .authorization_bearer(&token)
        .await
        .assert_status_ok();
    let (expires_at, updated_at) = session_times(&pool, &token).await;
    assert!(thirty_days_out(&expires_at), "{expires_at}");
    assert_ne!(updated_at, "long ago");

    let (base, pool) = common::ws_helpers::start_server().await;
    let (_, token) = common::create_test_user(&pool, "bob").await;
    expire_at(&pool, &token, chrono::Utc::now() + chrono::Duration::hours(1)).await;
    let _gateway = common::ws_helpers::ws_connect(&base, &token).await;
    let (expires_at, _) = session_times(&pool, &token).await;
    assert!(thirty_days_out(&expires_at), "{expires_at}");
}

/// A session with more than 29 days left isn't written: at most one write a day per session.
#[tokio::test]
async fn a_fresh_session_is_not_rewritten() {
    let (server, pool) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let fresh = chrono::Utc::now() + chrono::Duration::days(29) + chrono::Duration::hours(1);
    expire_at(&pool, &token, fresh).await;
    let before = session_times(&pool, &token).await;

    for _ in 0..3 {
        server
            .get("/api/servers")
            .authorization_bearer(&token)
            .await
            .assert_status_ok();
    }
    assert_eq!(session_times(&pool, &token).await, before);
}

/// An expired session stays refused, and isn't brought back.
#[tokio::test]
async fn an_expired_session_stays_refused() {
    let (server, pool) = setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    expire_at(&pool, &token, chrono::Utc::now() - chrono::Duration::minutes(1)).await;
    let before = session_times(&pool, &token).await;

    server
        .get("/api/servers")
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    assert_eq!(session_times(&pool, &token).await, before);
}
