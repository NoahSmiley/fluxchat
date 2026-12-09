//! Server mute and server deafen (src/voice_moderation.rs): who may set them, the voice token and
//! LiveKit holding the member to them, everyone seeing them, and their lasting until lifted.

mod common;

use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use livekit_protocol::{ParticipantInfo, TrackSource, UpdateParticipantRequest};
use prost::Message;
use serde_json::{json, Value};

/// What the fake LiveKit was asked: room, identity, and the permission it was given.
type Asked = Arc<Mutex<Vec<UpdateParticipantRequest>>>;

/// LiveKit's `UpdateParticipant`, answering as LiveKit does (protobuf), or "not found" for someone
/// it doesn't have in the room.
async fn update_participant(State(asked): State<Asked>, headers: HeaderMap, body: Bytes) -> Response {
    if !headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("Bearer "))
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let request = UpdateParticipantRequest::decode(body).unwrap();
    let unknown = request.identity == "nobody";
    asked.lock().unwrap().push(request);
    if unknown {
        return (StatusCode::NOT_FOUND, Json(json!({ "code": "not_found", "msg": "participant not found" })))
            .into_response();
    }
    ([("content-type", "application/protobuf")], ParticipantInfo::default().encode_to_vec()).into_response()
}

async fn fake_livekit() -> (String, Asked) {
    let asked = Asked::default();
    let app = Router::new()
        .route("/twirp/livekit.RoomService/UpdateParticipant", post(update_participant))
        .with_state(asked.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, asked)
}

fn config(livekit_url: &str) -> Config {
    Config {
        livekit_url: livekit_url.into(),
        livekit_api_key: "devkey".into(),
        livekit_api_secret: "secret-that-is-at-least-256-bits-long-for-hmac".into(),
        ..common::test_config()
    }
}

/// The claims of a JWT (signature not checked: the server signed it).
fn claims(jwt: &Value) -> Value {
    let payload = jwt.as_str().unwrap().split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

struct World {
    base: String,
    pool: sqlx::SqlitePool,
    asked: Asked,
    server_id: String,
    lounge: String,
    owner: (String, String),
    admin: (String, String),
    member: (String, String),
}

async fn world() -> World {
    let (livekit, asked) = fake_livekit().await;
    let (base, pool) = start_server_with(config(&livekit)).await;
    let owner = common::create_test_user(&pool, "alice").await;
    let admin = common::create_test_user(&pool, "bob").await;
    let member = common::create_test_user(&pool, "carol").await;
    let server_id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    common::add_member(&pool, &admin.0, &server_id, "admin").await;
    common::add_member(&pool, &member.0, &server_id, "member").await;
    let lounge = common::create_voice_channel(&pool, &server_id, "Lounge").await;
    World { base, pool, asked, server_id, lounge, owner, admin, member }
}

impl World {
    async fn moderate(&self, as_token: &str, user_id: &str, muted: bool, deafened: bool) -> StatusCode {
        reqwest::Client::new()
            .put(format!("{}/api/servers/{}/members/{user_id}/voice", self.base, self.server_id))
            .bearer_auth(as_token)
            .json(&json!({ "muted": muted, "deafened": deafened }))
            .send()
            .await
            .unwrap()
            .status()
    }

    /// The voice room token's grants for `token`'s user.
    async fn grants(&self, token: &str) -> Value {
        let body: Value = reqwest::Client::new()
            .post(format!("{}/api/voice/token", self.base))
            .bearer_auth(token)
            .json(&json!({ "channelId": self.lounge }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        claims(&body["token"])["video"].clone()
    }
}

async fn voice(ws: &mut WsStream, action: &str, channel_id: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": channel_id, "action": action, "e2ee": 1}),
    )
    .await;
}

/// The last voice_state for `channel_id` among `events`: each occupant's name, server mute and
/// server deafen.
fn occupants(events: &[Value], channel_id: &str) -> Option<Vec<(String, bool, bool)>> {
    events
        .iter()
        .rfind(|m| m["type"] == "voice_state" && m["channelId"] == channel_id)
        .map(|m| {
            m["participants"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| {
                    (
                        p["username"].as_str().unwrap().to_string(),
                        p["serverMuted"] == true,
                        p["serverDeafened"] == true,
                    )
                })
                .collect()
        })
}

#[tokio::test]
async fn the_voice_token_holds_a_muted_or_deafened_member_to_it() {
    let w = world().await;
    let free = w.grants(&w.member.1).await;
    assert_eq!((free["canPublish"].clone(), free["canSubscribe"].clone()), (json!(true), json!(true)));
    assert_eq!(free["canPublishSources"], json!(["microphone"]));

    assert_eq!(w.moderate(&w.admin.1, &w.member.0, true, false).await, StatusCode::NO_CONTENT);
    let muted = w.grants(&w.member.1).await;
    assert_eq!(muted["canPublish"], false, "{muted}");
    assert_eq!(muted["canSubscribe"], true);

    assert_eq!(w.moderate(&w.admin.1, &w.member.0, false, true).await, StatusCode::NO_CONTENT);
    let deafened = w.grants(&w.member.1).await;
    assert_eq!((deafened["canPublish"].clone(), deafened["canSubscribe"].clone()), (json!(false), json!(false)));

    // Lifted.
    assert_eq!(w.moderate(&w.admin.1, &w.member.0, false, false).await, StatusCode::NO_CONTENT);
    assert_eq!(w.grants(&w.member.1).await["canPublish"], true);
    // Nobody was in a call, so LiveKit had nothing to be told.
    assert!(w.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn only_admins_moderate_members_and_only_the_owner_moderates_admins() {
    let w = world().await;
    let (outsider_id, outsider) = common::create_test_user(&w.pool, "dave").await;
    assert_eq!(w.moderate(&w.member.1, &w.admin.0, true, false).await, StatusCode::FORBIDDEN);
    assert_eq!(w.moderate(&outsider, &w.member.0, true, false).await, StatusCode::FORBIDDEN);
    assert_eq!(w.moderate(&w.admin.1, &w.owner.0, true, false).await, StatusCode::FORBIDDEN);
    assert_eq!(w.moderate(&w.owner.1, &w.owner.0, true, false).await, StatusCode::FORBIDDEN);
    assert_eq!(w.moderate(&w.admin.1, &w.admin.0, true, false).await, StatusCode::FORBIDDEN);
    assert_eq!(w.moderate(&w.admin.1, &outsider_id, true, false).await, StatusCode::NOT_FOUND);
    assert_eq!(w.moderate(&w.owner.1, &w.admin.0, true, false).await, StatusCode::NO_CONTENT);
    assert_eq!(w.grants(&w.admin.1).await["canPublish"], false);
    // Recorded for the audit log.
    let entries: Vec<(String, String)> =
        sqlx::query_as("SELECT action, details FROM audit_log WHERE server_id = ?")
            .bind(&w.server_id)
            .fetch_all(&w.pool)
            .await
            .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0, "member_voice");
    let details: Value = serde_json::from_str(&entries[0].1).unwrap();
    assert_eq!(details, json!({ "muted": { "from": false, "to": true } }));
}

#[tokio::test]
async fn in_a_call_it_applies_at_once_everyone_sees_it_and_it_outlasts_a_rejoin() {
    let w = world().await;
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    let mut alice = ws_connect(&w.base, &w.owner.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    drain_messages(&mut carol).await;
    drain_messages(&mut alice).await;

    assert_eq!(w.moderate(&w.admin.1, &w.member.0, true, false).await, StatusCode::NO_CONTENT);
    // LiveKit took the microphone away: everything but publishing, microphone only.
    let asked = w.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert_eq!((asked[0].room.as_str(), asked[0].identity.as_str()), (w.lounge.as_str(), w.member.0.as_str()));
    let permission = asked[0].permission.clone().unwrap();
    assert!(!permission.can_publish && permission.can_subscribe && permission.can_publish_data);
    assert_eq!(permission.can_publish_sources, [TrackSource::Microphone as i32]);
    // Everyone sees it, the member included.
    let seen = [("carol".to_string(), true, false)];
    assert_eq!(occupants(&drain_messages(&mut alice).await, &w.lounge).unwrap(), seen);
    assert_eq!(occupants(&drain_messages(&mut carol).await, &w.lounge).unwrap(), seen);

    // Leaving and joining again doesn't lift it.
    voice(&mut carol, "leave", &w.lounge).await;
    drain_messages(&mut alice).await;
    voice(&mut carol, "join", &w.lounge).await;
    assert_eq!(occupants(&drain_messages(&mut alice).await, &w.lounge).unwrap(), seen);

    // Deafened: hears nobody, and muted too. Lifted: both back.
    assert_eq!(w.moderate(&w.admin.1, &w.member.0, false, true).await, StatusCode::NO_CONTENT);
    let deafened = w.asked.lock().unwrap().last().unwrap().permission.clone().unwrap();
    assert!(!deafened.can_publish && !deafened.can_subscribe);
    assert_eq!(
        occupants(&drain_messages(&mut alice).await, &w.lounge).unwrap(),
        [("carol".to_string(), false, true)]
    );
    assert_eq!(w.moderate(&w.admin.1, &w.member.0, false, false).await, StatusCode::NO_CONTENT);
    let lifted = w.asked.lock().unwrap().last().unwrap().permission.clone().unwrap();
    assert!(lifted.can_publish && lifted.can_subscribe);
    assert_eq!(
        occupants(&drain_messages(&mut alice).await, &w.lounge).unwrap(),
        [("carol".to_string(), false, false)]
    );
    // The same again changes nothing and asks LiveKit nothing.
    let before = w.asked.lock().unwrap().len();
    assert_eq!(w.moderate(&w.admin.1, &w.member.0, false, false).await, StatusCode::NO_CONTENT);
    assert_eq!(w.asked.lock().unwrap().len(), before);
}
