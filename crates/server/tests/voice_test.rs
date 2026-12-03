mod common;

use common::setup;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::json;

#[tokio::test]
async fn voice_token_channel_not_found() {
    let (server, pool) = setup().await;

    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": "nonexistent-channel-id" }))
        .await;

    res.assert_status(StatusCode::NOT_FOUND);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Channel not found");
}

#[tokio::test]
async fn voice_token_not_a_voice_channel() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let text_channel_id = common::create_text_channel(&pool, &server_id, "chat").await;

    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": text_channel_id }))
        .await;

    res.assert_status(StatusCode::BAD_REQUEST);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Not a voice channel");
}

#[tokio::test]
async fn voice_token_not_a_member() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (_, outsider_token) = common::create_test_user(&pool, "outsider").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    let voice_channel_id = common::create_voice_channel(&pool, &server_id, "Voice").await;

    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&outsider_token)
        .json(&json!({ "channelId": voice_channel_id }))
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Not a member of this server");
}

#[tokio::test]
async fn voice_token_livekit_not_configured() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let voice_channel_id = common::create_voice_channel(&pool, &server_id, "Voice").await;

    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": voice_channel_id }))
        .await;

    res.assert_status(StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = res.json();
    assert!(body["error"]
        .as_str()
        .unwrap()
        .contains("LiveKit not configured"));
}

/// The claims of a JWT (signature not checked: the server signed it).
fn claims(jwt: &serde_json::Value) -> serde_json::Value {
    let payload = jwt.as_str().unwrap().split('.').nth(1).unwrap();
    // base64url without padding
    let mut bits = 0u32;
    let mut n = 0;
    let mut bytes = Vec::new();
    for c in payload.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => continue,
        } as u32;
        bits = (bits << 6) | v;
        n += 6;
        if n >= 8 {
            n -= 8;
            bytes.push((bits >> n) as u8);
            bits &= (1 << n) - 1;
        }
    }
    serde_json::from_slice(&bytes).unwrap()
}

async fn configured_server() -> (TestServer, String, String) {
    use flux_server::{config::Config, routes};

    let pool = common::setup_test_db().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let voice_channel_id = common::create_voice_channel(&pool, &server_id, "Voice").await;
    let config = Config {
        livekit_api_key: "devkey".into(),
        livekit_api_secret: "secret-that-is-at-least-256-bits-long-for-hmac".into(),
        ..common::test_config()
    };
    let state = common::test_state(pool.clone(), config);
    (
        TestServer::new(routes::build_router(state)).unwrap(),
        token,
        voice_channel_id,
    )
}

#[tokio::test]
async fn voice_token_issues_a_voice_room_and_a_screen_room() {
    let (server, token, channel) = configured_server().await;
    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": channel }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    // Both rooms live on the self-hosted server.
    assert_eq!(body["url"], "ws://localhost:7880");
    assert_eq!(body["screenUrl"], "ws://localhost:7880");

    // The voice room (the native client's, iOS's, the browser's voice) carries microphones only.
    let voice = claims(&body["token"]);
    assert_eq!(voice["video"]["room"], channel.as_str());
    assert_eq!(voice["video"]["canPublish"], true);
    assert_eq!(voice["video"]["canPublishSources"], json!(["microphone"]));

    // The screen room (the webview's) carries screen share and its audio, never voice.
    let screen = claims(&body["screenToken"]);
    assert_eq!(screen["video"]["room"], format!("{channel}:screen"));
    assert_eq!(
        screen["video"]["canPublishSources"],
        json!(["screen_share", "screen_share_audio"])
    );
    assert_eq!(voice["sub"], screen["sub"]);
}

#[tokio::test]
async fn viewer_tokens_only_watch_the_screen_room() {
    let (server, token, channel) = configured_server().await;
    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": channel, "viewer": true }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    for key in ["token", "screenToken"] {
        let c = claims(&body[key]);
        assert_eq!(c["video"]["room"], format!("{channel}:screen"));
        assert!(c["sub"].as_str().unwrap().ends_with("-viewer"));
        assert_ne!(c["video"]["canPublish"], true);
    }
}

#[tokio::test]
async fn desktop_clients_get_a_stream_token_that_only_publishes_the_screen() {
    let (server, token, channel) = configured_server().await;
    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": channel, "stream": true }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let voice = claims(&body["token"]);
    let stream = claims(&body["streamToken"]);
    // The native publisher: <userId>-stream in the screen room, the screen and its audio only,
    // watching nothing.
    assert_eq!(
        stream["sub"],
        format!("{}-stream", voice["sub"].as_str().unwrap())
    );
    assert_eq!(stream["video"]["room"], format!("{channel}:screen"));
    assert_eq!(stream["video"]["canPublish"], true);
    assert_eq!(
        stream["video"]["canPublishSources"],
        json!(["screen_share", "screen_share_audio"])
    );
    assert_ne!(stream["video"]["canSubscribe"], true);
    // Everything else is as before: the webview still watches the screen room as the member.
    let screen = claims(&body["screenToken"]);
    assert_eq!(screen["sub"], voice["sub"]);
    assert_eq!(voice["video"]["canPublishSources"], json!(["microphone"]));
}

#[tokio::test]
async fn no_stream_token_unless_asked_or_for_viewers() {
    let (server, token, channel) = configured_server().await;
    let body: serde_json::Value = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": channel }))
        .await
        .json();
    assert!(body.get("streamToken").is_none());

    let body: serde_json::Value = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&json!({ "channelId": channel, "viewer": true, "stream": true }))
        .await
        .json();
    assert!(body.get("streamToken").is_none());
}
