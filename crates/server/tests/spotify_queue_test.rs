mod common;

use common::setup;

use axum::http::StatusCode;
use serde_json::json;

#[tokio::test]
async fn add_to_queue_and_get() {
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
    let body: serde_json::Value = res.json();
    let session_id = body["sessionId"].as_str().unwrap().to_string();

    // Add track to queue
    let res = server
        .post(&format!("/api/spotify/sessions/{}/queue", session_id))
        .authorization_bearer(&token)
        .json(&json!({
            "trackUri": "spotify:track:abc123",
            "trackName": "Test Song",
            "trackArtist": "Test Artist",
            "trackAlbum": "Test Album",
            "trackImageUrl": "https://img.example.com/cover.jpg",
            "trackDurationMs": 210000,
            "source": "spotify"
        }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["id"].as_str().is_some());

    // Verify the track is in the queue via get session
    let res = server
        .get(&format!(
            "/api/spotify/sessions/channel/{}",
            voice_channel_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let queue = body["queue"].as_array().unwrap();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0]["trackName"], "Test Song");
    assert_eq!(queue[0]["trackArtist"], "Test Artist");
}

#[tokio::test]
async fn queue_positions_follow_insertion_order() {
    let (server, pool) = setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_server_id, voice_channel_id) =
        common::create_server_with_voice_channel(&pool, &user_id).await;

    let session_id = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await
        .json::<serde_json::Value>()["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    for name in ["first", "second", "third"] {
        server
            .post(&format!("/api/spotify/sessions/{session_id}/queue"))
            .authorization_bearer(&token)
            .json(&json!({
                "trackUri": format!("yt:{name}"),
                "trackName": name,
                "trackArtist": "Artist",
                "trackDurationMs": 1000,
                "source": "youtube"
            }))
            .await
            .assert_status_ok();
    }

    let body: serde_json::Value = server
        .get(&format!("/api/spotify/sessions/channel/{voice_channel_id}"))
        .authorization_bearer(&token)
        .await
        .json();
    let queue = body["queue"].as_array().unwrap();
    let order: Vec<_> = queue
        .iter()
        .map(|item| (item["trackName"].clone(), item["position"].clone()))
        .collect();
    assert_eq!(
        order,
        [
            (json!("first"), json!(0)),
            (json!("second"), json!(1)),
            (json!("third"), json!(2))
        ]
    );
    assert_eq!(queue[0]["source"], "youtube");
}

#[tokio::test]
async fn add_to_unknown_session_is_404() {
    let (server, pool) = setup().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .post("/api/spotify/sessions/nope/queue")
        .authorization_bearer(&token)
        .json(&json!({
            "trackUri": "spotify:track:x",
            "trackName": "x",
            "trackArtist": "x",
            "trackDurationMs": 1
        }))
        .await;
    res.assert_status_not_found();
}

#[tokio::test]
async fn remove_from_queue() {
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
    let body: serde_json::Value = res.json();
    let session_id = body["sessionId"].as_str().unwrap().to_string();

    // Add track to queue
    let res = server
        .post(&format!("/api/spotify/sessions/{}/queue", session_id))
        .authorization_bearer(&token)
        .json(&json!({
            "trackUri": "spotify:track:xyz789",
            "trackName": "Remove Me",
            "trackArtist": "Artist",
            "trackDurationMs": 180000,
            "source": "spotify"
        }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let item_id = body["id"].as_str().unwrap().to_string();

    // Remove from queue
    let res = server
        .delete(&format!(
            "/api/spotify/sessions/{}/queue/{}",
            session_id, item_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["success"], true);

    // Verify queue is now empty
    let res = server
        .get(&format!(
            "/api/spotify/sessions/channel/{}",
            voice_channel_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["queue"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn delete_session_only_host() {
    let (server, pool) = setup().await;

    let (user_a_id, token_a) = common::create_test_user(&pool, "alice").await;
    let (user_b_id, token_b) = common::create_test_user(&pool, "bob").await;

    let (server_id, voice_channel_id) =
        common::create_server_with_voice_channel(&pool, &user_a_id).await;
    common::add_member(&pool, &user_b_id, &server_id, "member").await;

    // User A creates session (becomes host)
    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token_a)
        .json(&json!({ "voiceChannelId": voice_channel_id }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let session_id = body["sessionId"].as_str().unwrap().to_string();

    // User B tries to delete the session (not the host)
    let res = server
        .delete(&format!("/api/spotify/sessions/{}/end", session_id))
        .authorization_bearer(&token_b)
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Not the host");

    // Host (User A) can delete
    let res = server
        .delete(&format!("/api/spotify/sessions/{}/end", session_id))
        .authorization_bearer(&token_a)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["success"], true);
}
