mod common;

use axum::http::StatusCode;
use axum_test::TestServer;

async fn setup() -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    let server = TestServer::new(common::create_test_app(pool.clone())).unwrap();
    (server, pool)
}

#[tokio::test]
async fn audio_stream_requires_a_session() {
    let (server, _pool) = setup().await;

    server
        .get("/api/youtube/audio/dQw4w9WgXcQ")
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    server
        .get("/api/youtube/audio/dQw4w9WgXcQ?token=not-a-session")
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn audio_stream_accepts_a_session_token_in_the_query() {
    let (server, pool) = setup().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice@test.com", "alice", "pass123").await;

    // Authenticated, so the request gets as far as video id validation.
    server
        .get(&format!("/api/youtube/audio/bad%20id?token={token}"))
        .await
        .assert_status(StatusCode::BAD_REQUEST);
}
