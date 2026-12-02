mod common;

use axum::http::StatusCode;
use common::setup;
use serde_json::json;

/// Listening sessions belong to a voice channel; only members of that channel's
/// server may create, read or edit them.
#[tokio::test]
async fn outsiders_cannot_use_a_servers_listening_session() {
    let (server, pool) = setup().await;
    let (owner_id, owner) = common::create_test_user(&pool, "alice").await;
    let (_outsider_id, outsider) = common::create_test_user(&pool, "mallory").await;
    let (_server_id, channel) = common::create_server_with_voice_channel(&pool, &owner_id).await;

    server
        .post("/api/spotify/sessions")
        .authorization_bearer(&outsider)
        .json(&json!({ "voiceChannelId": channel }))
        .await
        .assert_status(StatusCode::FORBIDDEN);

    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&owner)
        .json(&json!({ "voiceChannelId": channel }))
        .await;
    res.assert_status_ok();
    let session_id = res.json::<serde_json::Value>()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .get(&format!("/api/spotify/sessions/channel/{channel}"))
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    let track = json!({
        "trackUri": "spotify:track:abc",
        "trackName": "Song",
        "trackArtist": "Artist",
        "trackDurationMs": 1000
    });
    server
        .post(&format!("/api/spotify/sessions/{session_id}/queue"))
        .authorization_bearer(&outsider)
        .json(&track)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    let res = server
        .post(&format!("/api/spotify/sessions/{session_id}/queue"))
        .authorization_bearer(&owner)
        .json(&track)
        .await;
    res.assert_status_ok();
    let item_id = res.json::<serde_json::Value>()["id"]
        .as_str()
        .unwrap()
        .to_string();

    server
        .delete(&format!(
            "/api/spotify/sessions/{session_id}/queue/{item_id}"
        ))
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_session_for_an_unknown_channel_is_404() {
    let (server, pool) = setup().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice").await;

    server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": uuid::Uuid::new_v4().to_string() }))
        .await
        .assert_status(StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn removing_from_an_unknown_session_is_404() {
    let (server, pool) = setup().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice").await;

    server
        .delete(&format!(
            "/api/spotify/sessions/{}/queue/item",
            uuid::Uuid::new_v4()
        ))
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NOT_FOUND);
}
