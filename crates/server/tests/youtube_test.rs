mod common;

use axum::http::StatusCode;

/// `<audio>` can't send headers, so the session may also come as `?token=`; without one, no
/// audio.
#[tokio::test]
async fn audio_streams_need_a_session_from_a_header_or_the_query() {
    let (server, pool) = common::setup().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice").await;

    for path in [
        "/api/youtube/audio/dQw4w9WgXcQ".to_string(),
        "/api/youtube/audio/dQw4w9WgXcQ?token=not-a-session".to_string(),
    ] {
        server
            .get(&path)
            .await
            .assert_status(StatusCode::UNAUTHORIZED);
    }
    // Authenticated, so the request gets as far as video id validation.
    server
        .get(&format!("/api/youtube/audio/bad%20id?token={token}"))
        .await
        .assert_status(StatusCode::BAD_REQUEST);
}
