mod common;

use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use flux_server::config::Config;
use serde_json::{json, Value};

#[tokio::test]
async fn tokens_only_for_voice_channels_of_ones_own_servers() {
    let (server, pool) = common::setup().await;
    let (owner_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    let text = common::create_text_channel(&pool, &server_id, "chat").await;
    let voice = common::create_voice_channel(&pool, &server_id, "Voice").await;

    for (token, channel, status, error) in [
        (&token, "nonexistent-channel-id", 404, "Channel not found"),
        (&token, &text, 400, "Not a voice channel"),
        (&outsider, &voice, 403, "Not a member of this server"),
        (
            &token,
            &voice,
            503,
            "LiveKit not configured. Set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env",
        ),
    ] {
        let res = server
            .post("/api/voice/token")
            .authorization_bearer(token)
            .json(&json!({ "channelId": channel }))
            .await;
        res.assert_status(StatusCode::from_u16(status).unwrap());
        assert_eq!(res.json::<Value>()["error"], error);
    }
}

/// The claims of a JWT (signature not checked: the server signed it).
fn claims(jwt: &Value) -> Value {
    let payload = jwt.as_str().unwrap().split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

/// What `/api/voice/token` answers for `body` with LiveKit configured.
async fn tokens(body: Value) -> (Value, String) {
    tokens_with(body, common::test_config()).await
}

async fn tokens_with(body: Value, config: Config) -> (Value, String) {
    let pool = common::setup_test_db().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let channel = common::create_voice_channel(&pool, &server_id, "Voice").await;
    let config = Config {
        livekit_api_key: "devkey".into(),
        livekit_api_secret: "secret-that-is-at-least-256-bits-long-for-hmac".into(),
        ..config
    };
    let server = common::serve(pool, config);
    let mut body = body;
    body["channelId"] = json!(channel);
    let res = server
        .post("/api/voice/token")
        .authorization_bearer(&token)
        .json(&body)
        .await;
    res.assert_status_ok();
    (res.json(), channel)
}

#[tokio::test]
async fn voice_token_issues_a_voice_room_and_a_screen_room() {
    let (body, channel) = tokens(json!({})).await;
    // Both rooms live on the self-hosted server.
    assert_eq!(body["url"], "ws://localhost:7880");
    assert_eq!(body["screenUrl"], "ws://localhost:7880");
    assert!(body.get("streamToken").is_none());
    assert!(body.get("streamUploadKbps").is_none());

    // The voice room (the native client's, the browser's voice) carries microphones only.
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
    let (body, channel) = tokens(json!({ "viewer": true, "stream": true })).await;
    assert!(body.get("streamToken").is_none());
    for key in ["token", "screenToken"] {
        let c = claims(&body[key]);
        assert_eq!(c["video"]["room"], format!("{channel}:screen"));
        assert!(c["sub"].as_str().unwrap().ends_with("-viewer"));
        assert_ne!(c["video"]["canPublish"], true);
    }
}

#[tokio::test]
async fn desktop_clients_get_a_stream_token_that_only_publishes_the_screen() {
    let (body, channel) = tokens(json!({ "stream": true })).await;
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

/// Every copy of a stream (one per member in the screen room) goes out through the server's
/// upload: the stream token comes with the upload streams may use, which the app shares out.
#[tokio::test]
async fn the_stream_token_comes_with_the_upload_streams_may_use() {
    let (body, _) = tokens(json!({ "stream": true })).await;
    assert_eq!(body["streamUploadKbps"], 24_000);
    let (body, _) = tokens_with(
        json!({ "stream": true }),
        Config {
            stream_upload_kbps: 30_000,
            ..common::test_config()
        },
    )
    .await;
    assert_eq!(body["streamUploadKbps"], 30_000);
    // 0: no limit, so nothing to share out.
    let (body, _) = tokens_with(
        json!({ "stream": true }),
        Config {
            stream_upload_kbps: 0,
            ..common::test_config()
        },
    )
    .await;
    assert!(body.get("streamToken").is_some());
    assert!(body.get("streamUploadKbps").is_none());
    // Viewers never stream.
    let (body, _) = tokens(json!({ "viewer": true, "stream": true })).await;
    assert!(body.get("streamUploadKbps").is_none());
}
