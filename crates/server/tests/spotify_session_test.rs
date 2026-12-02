mod common;

use common::setup;

use serde_json::json;

#[tokio::test]
async fn create_session() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let (_server_id, voice_channel_id) =
        common::create_server_with_voice_channel(&pool, &user_id).await;

    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["sessionId"].as_str().is_some());
    assert!(!body["sessionId"].as_str().unwrap().is_empty());
    // First creation should not have "existing" field set to true
    assert!(body.get("existing").is_none() || body["existing"] != true);
}

#[tokio::test]
async fn create_session_returns_existing() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let (_server_id, voice_channel_id) =
        common::create_server_with_voice_channel(&pool, &user_id).await;

    // Create first session
    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await;

    res.assert_status_ok();
    let body1: serde_json::Value = res.json();
    let session_id = body1["sessionId"].as_str().unwrap().to_string();

    // Create again for same channel
    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await;

    res.assert_status_ok();
    let body2: serde_json::Value = res.json();
    assert_eq!(body2["sessionId"], session_id);
    assert_eq!(body2["existing"], true);
}

#[tokio::test]
async fn get_session_exists() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let (_server_id, voice_channel_id) =
        common::create_server_with_voice_channel(&pool, &user_id).await;

    // Create session
    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await;

    res.assert_status_ok();

    // Get session by channel ID
    let res = server
        .get(&format!(
            "/api/spotify/sessions/channel/{}",
            voice_channel_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["session"].is_object());
    assert_eq!(body["session"]["voiceChannelId"], voice_channel_id);
    assert!(body["queue"].is_array());
}

#[tokio::test]
async fn get_session_not_found() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    // A real channel with no session yet.
    let (_server_id, channel_id) = common::create_server_with_voice_channel(&pool, &user_id).await;

    let res = server
        .get(&format!("/api/spotify/sessions/channel/{}", channel_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["session"].is_null());
    assert!(body["queue"].as_array().unwrap().is_empty());
}
