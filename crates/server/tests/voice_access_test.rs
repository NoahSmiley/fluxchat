//! Who may be in a call's LiveKit rooms (src/voice_access.rs): voice tokens that last minutes,
//! leavers taken out of both rooms through LiveKit's RoomService, a deleted channel's rooms
//! deleted, and the sweep that takes out anyone else, back with an old token.

mod common;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use common::ws_helpers::{drain_messages, send_json, ws_connect, WsStream};
use flux_server::config::Config;
use flux_server::AppState;
use livekit_protocol::{
    DeleteRoomRequest, DeleteRoomResponse, ListParticipantsRequest, ListParticipantsResponse,
    ListRoomsResponse, ParticipantInfo, RemoveParticipantResponse, Room, RoomParticipantIdentity,
};
use prost::Message;
use serde_json::{json, Value};

/// A LiveKit with rooms and the people in them, as its RoomService answers, and what it was asked
/// to remove or delete.
#[derive(Default)]
struct Fake {
    rooms: HashMap<String, Vec<String>>,
    removed: Vec<(String, String)>,
    deleted: Vec<String>,
    /// How long a removal takes to land, as LiveKit's does while the old session disconnects.
    remove_delay: Duration,
}

type Shared = Arc<Mutex<Fake>>;

fn protobuf(message: impl Message) -> Response {
    ([("content-type", "application/protobuf")], message.encode_to_vec()).into_response()
}

async fn room_service(State(fake): State<Shared>, Path(method): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    if !headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("Bearer "))
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if method == "RemoveParticipant" {
        let delay = fake.lock().unwrap().remove_delay;
        tokio::time::sleep(delay).await;
    }
    let mut fake = fake.lock().unwrap();
    match method.as_str() {
        "RemoveParticipant" => {
            let RoomParticipantIdentity { room, identity, .. } = RoomParticipantIdentity::decode(body).unwrap();
            let present = fake.rooms.get_mut(&room).and_then(|people| {
                let at = people.iter().position(|p| *p == identity)?;
                Some(people.remove(at))
            });
            fake.removed.push((room, identity));
            if present.is_none() {
                return (StatusCode::NOT_FOUND, Json(json!({ "code": "not_found", "msg": "participant not found" })))
                    .into_response();
            }
            protobuf(RemoveParticipantResponse::default())
        }
        "ListRooms" => protobuf(ListRoomsResponse {
            rooms: fake.rooms.keys().map(|name| Room { name: name.clone(), ..Default::default() }).collect(),
        }),
        "ListParticipants" => {
            let ListParticipantsRequest { room } = ListParticipantsRequest::decode(body).unwrap();
            let participants = fake.rooms.get(&room).cloned().unwrap_or_default();
            protobuf(ListParticipantsResponse {
                participants: participants
                    .into_iter()
                    .map(|identity| ParticipantInfo { identity, ..Default::default() })
                    .collect(),
            })
        }
        "DeleteRoom" => {
            let DeleteRoomRequest { room } = DeleteRoomRequest::decode(body).unwrap();
            fake.rooms.remove(&room);
            fake.deleted.push(room);
            protobuf(DeleteRoomResponse::default())
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn fake_livekit() -> (String, Shared) {
    let fake = Shared::default();
    let app = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, fake)
}

struct World {
    base: String,
    state: Arc<AppState>,
    fake: Shared,
    server_id: String,
    lounge: String,
    owner: (String, String),
    member: (String, String),
}

async fn world() -> World {
    let (livekit, fake) = fake_livekit().await;
    let config = Config {
        livekit_url: livekit,
        livekit_api_key: "devkey".into(),
        livekit_api_secret: "secret-that-is-at-least-256-bits-long-for-hmac".into(),
        ..common::test_config()
    };
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), config);
    let app = flux_server::routes::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let owner = common::create_test_user(&pool, "alice").await;
    let member = common::create_test_user(&pool, "carol").await;
    let server_id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    common::add_member(&pool, &member.0, &server_id, "member").await;
    let lounge = common::create_voice_channel(&pool, &server_id, "Lounge").await;
    World { base, state, fake, server_id, lounge, owner, member }
}

impl World {
    async fn token(&self, session: &str, body: Value) -> Value {
        let answer = reqwest::Client::new()
            .post(format!("{}/api/voice/token", self.base))
            .bearer_auth(session)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        answer.json().await.unwrap()
    }

    /// LiveKit has `user_id` in both of the lounge's rooms, with their stream and pop-out.
    fn in_livekit(&self, user_id: &str) {
        let mut fake = self.fake.lock().unwrap();
        fake.rooms.entry(self.lounge.clone()).or_default().push(user_id.into());
        let screen = fake.rooms.entry(format!("{}:screen", self.lounge)).or_default();
        for identity in [user_id.to_string(), format!("{user_id}-stream"), format!("{user_id}-viewer")] {
            screen.push(identity);
        }
    }

    /// `user_id`'s sessions leave LiveKit on their own (the app disconnecting them).
    fn gone_from_livekit(&self, user_id: &str) {
        let mut fake = self.fake.lock().unwrap();
        for people in fake.rooms.values_mut() {
            people.retain(|identity| {
                ![user_id.to_string(), format!("{user_id}-stream"), format!("{user_id}-viewer")].contains(identity)
            });
        }
    }

    /// Which of `user_id`'s identities LiveKit has, as (room, identity).
    fn sessions_of(&self, user_id: &str) -> HashSet<(String, String)> {
        let fake = self.fake.lock().unwrap();
        self.lounge_identities(user_id)
            .into_iter()
            .filter(|(room, identity)| fake.rooms.get(room).is_some_and(|people| people.contains(identity)))
            .collect()
    }

    /// Waits for the background removals to reach the fake LiveKit.
    async fn removed(&self, at_least: usize) -> HashSet<(String, String)> {
        for _ in 0..100 {
            let removed = self.fake.lock().unwrap().removed.clone();
            if removed.len() >= at_least {
                return removed.into_iter().collect();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("LiveKit was asked to remove {:?}", self.fake.lock().unwrap().removed);
    }

    fn lounge_identities(&self, user_id: &str) -> HashSet<(String, String)> {
        let screen = format!("{}:screen", self.lounge);
        [
            (self.lounge.clone(), user_id.to_string()),
            (screen.clone(), user_id.to_string()),
            (screen.clone(), format!("{user_id}-stream")),
            (screen, format!("{user_id}-viewer")),
        ]
        .into_iter()
        .collect()
    }

    async fn sweep(&self) -> Vec<(String, String)> {
        let client = flux_server::voice_access::room_client(&self.state.config).unwrap();
        let channels: HashSet<String> = [self.lounge.clone()].into_iter().collect();
        flux_server::voice_access::sweep(&client, &self.state.gateway, &self.state.voice_access, &channels)
            .await
            .unwrap()
    }
}

async fn voice(ws: &mut WsStream, action: &str, channel_id: &str) {
    send_json(ws, &json!({"type": "voice_state_update", "channelId": channel_id, "action": action, "e2ee": 1})).await;
    // Handled before anything that follows.
    drain_messages(ws).await;
}

/// The claims of a JWT (signature not checked: the server signed it).
fn claims(jwt: &Value) -> Value {
    let payload = jwt.as_str().unwrap().split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

#[tokio::test]
async fn voice_tokens_last_ten_minutes() {
    let w = world().await;
    let tokens = w.token(&w.member.1, json!({ "channelId": w.lounge, "stream": true })).await;
    for name in ["token", "screenToken", "streamToken"] {
        let c = claims(&tokens[name]);
        let lifetime = c["exp"].as_i64().unwrap() - c["nbf"].as_i64().unwrap();
        assert_eq!(lifetime, 600, "{name}: {c}");
    }
    let viewer = w.token(&w.member.1, json!({ "channelId": w.lounge, "viewer": true })).await;
    let c = claims(&viewer["token"]);
    assert_eq!(c["sub"], format!("{}-viewer", w.member.0));
    assert_eq!(c["exp"].as_i64().unwrap() - c["nbf"].as_i64().unwrap(), 600);
}

#[tokio::test]
async fn leaving_takes_every_identity_out_of_both_rooms() {
    let w = world().await;
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    // In the call: nobody is removed.
    assert!(w.fake.lock().unwrap().removed.is_empty());

    voice(&mut carol, "leave", &w.lounge).await;
    assert_eq!(w.removed(4).await, w.lounge_identities(&w.member.0));
    assert!(w.fake.lock().unwrap().rooms.values().all(|people| people.is_empty()));
}

#[tokio::test]
async fn an_admins_move_and_leaving_the_server_take_them_out_too() {
    let w = world().await;
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    let other = common::create_voice_channel(&w.state.db, &w.server_id, "Other").await;
    let moved = reqwest::Client::new()
        .post(format!("{}/api/servers/{}/rooms/{}/move", w.base, w.server_id, w.lounge))
        .bearer_auth(&w.owner.1)
        .json(&json!({ "userId": w.member.0, "targetChannelId": other }))
        .send()
        .await
        .unwrap();
    assert!(moved.status().is_success(), "{}", moved.status());
    assert_eq!(w.removed(4).await, w.lounge_identities(&w.member.0));

    // Back in the lounge, then removed from the server: out of the call, and of LiveKit.
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    w.fake.lock().unwrap().removed.clear();
    let kicked = reqwest::Client::new()
        .delete(format!("{}/api/servers/{}/members/{}", w.base, w.server_id, w.member.0))
        .bearer_auth(&w.owner.1)
        .send()
        .await
        .unwrap();
    assert!(kicked.status().is_success(), "{}", kicked.status());
    let removed = w.removed(4).await;
    assert!(w.lounge_identities(&w.member.0).is_subset(&removed), "{removed:?}");
}

#[tokio::test]
async fn someone_back_already_is_left_alone() {
    let w = world().await;
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    voice(&mut carol, "leave", &w.lounge).await;
    w.removed(4).await;
    w.fake.lock().unwrap().removed.clear();

    // A fresh token after leaving: on the way back in, so the sweep leaves them be.
    w.token(&w.member.1, json!({ "channelId": w.lounge })).await;
    w.in_livekit(&w.member.0);
    assert!(w.sweep().await.is_empty());
    assert!(w.sweep().await.is_empty());
    assert!(w.fake.lock().unwrap().removed.is_empty());
}

#[tokio::test]
async fn the_sweep_takes_out_whoever_isnt_entitled_seen_twice() {
    let w = world().await;
    let (eve, eve_session) = common::create_test_user(&w.state.db, "eve").await;
    common::add_member(&w.state.db, &eve, &w.server_id, "member").await;
    // alice is in the call. eve was, and left; she is back in LiveKit with a token from before.
    let mut alice = ws_connect(&w.base, &w.owner.1).await;
    voice(&mut alice, "join", &w.lounge).await;
    w.token(&eve_session, json!({ "channelId": w.lounge })).await;
    let mut eve_ws = ws_connect(&w.base, &eve_session).await;
    voice(&mut eve_ws, "join", &w.lounge).await;
    voice(&mut eve_ws, "leave", &w.lounge).await;
    // Her leave's own removals (LiveKit didn't have her yet) are done before she comes back.
    w.removed(4).await;
    w.fake.lock().unwrap().removed.clear();
    w.fake.lock().unwrap().rooms.clear();
    w.in_livekit(&w.owner.0);
    w.in_livekit(&eve);
    // Someone LiveKit has that Flux never let in, and a room that isn't a voice channel's.
    w.fake.lock().unwrap().rooms.get_mut(&w.lounge).unwrap().push("mallory".into());
    w.fake.lock().unwrap().rooms.insert("not-a-call".into(), vec!["dave".into()]);

    // Once is not enough: someone between their token and their join looks the same for a moment.
    assert!(w.sweep().await.is_empty());
    let mut removed: Vec<_> = w.sweep().await;
    removed.sort();
    let mut expected: Vec<_> = w.lounge_identities(&eve).into_iter().collect();
    expected.push((w.lounge.clone(), "mallory".into()));
    expected.sort();
    assert_eq!(removed, expected);
    let fake = w.fake.lock().unwrap();
    assert!(fake.rooms[&w.lounge].contains(&w.owner.0));
    assert_eq!(fake.rooms["not-a-call"], ["dave"]);
}

#[tokio::test]
async fn a_deleted_voice_channel_takes_its_rooms_with_it() {
    let w = world().await;
    w.in_livekit(&w.member.0);
    let deleted = reqwest::Client::new()
        .delete(format!("{}/api/servers/{}/channels/{}", w.base, w.server_id, w.lounge))
        .bearer_auth(&w.owner.1)
        .send()
        .await
        .unwrap();
    assert!(deleted.status().is_success(), "{}", deleted.status());
    for _ in 0..100 {
        if w.fake.lock().unwrap().deleted.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut rooms = w.fake.lock().unwrap().deleted.clone();
    rooms.sort();
    assert_eq!(rooms, [w.lounge.clone(), format!("{}:screen", w.lounge)]);
}

#[tokio::test]
async fn leaving_and_rejoining_at_once_never_takes_out_the_new_sessions() {
    let w = world().await;
    // Each removal takes a while to land, as LiveKit's does while the old session goes.
    w.fake.lock().unwrap().remove_delay = Duration::from_millis(150);
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    w.token(&w.member.1, json!({ "channelId": w.lounge, "stream": true })).await;
    w.in_livekit(&w.member.0);
    voice(&mut carol, "join", &w.lounge).await;

    // Leave, and back at once (the phone's "rejoin from Home's live row"): as it leaves, the
    // app's own sessions go; then a fresh token, its new sessions, and the join.
    let state_update =
        |action: &str| json!({"type": "voice_state_update", "channelId": w.lounge, "action": action, "e2ee": 1});
    send_json(&mut carol, &state_update("leave")).await;
    for _ in 0..200 {
        if w.state.gateway.voice_connection(&w.lounge, &w.member.0).await.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    w.gone_from_livekit(&w.member.0);
    w.token(&w.member.1, json!({ "channelId": w.lounge, "stream": true })).await;
    w.in_livekit(&w.member.0);
    send_json(&mut carol, &state_update("join")).await;

    // Long past every removal the leave could make (four of 150 ms).
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(
        w.sessions_of(&w.member.0),
        w.lounge_identities(&w.member.0),
        "a removal for the leave took out the rejoin's sessions: {:?}",
        w.fake.lock().unwrap().removed
    );
    // And the call goes on, in the gateway's voice state.
    assert!(w.state.gateway.voice_connection(&w.lounge, &w.member.0).await.is_some());
}

#[tokio::test]
async fn a_leave_with_no_rejoin_still_takes_every_identity_out_however_slow_livekit_is() {
    let w = world().await;
    w.fake.lock().unwrap().remove_delay = Duration::from_millis(50);
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    voice(&mut carol, "leave", &w.lounge).await;
    assert_eq!(w.removed(4).await, w.lounge_identities(&w.member.0));
    assert!(w.sessions_of(&w.member.0).is_empty());
}

#[tokio::test]
async fn a_join_on_the_gateway_in_the_middle_of_a_removal_stops_the_rest_of_it() {
    let w = world().await;
    w.fake.lock().unwrap().remove_delay = Duration::from_millis(300);
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    voice(&mut carol, "join", &w.lounge).await;
    w.in_livekit(&w.member.0);
    let state_update =
        |action: &str| json!({"type": "voice_state_update", "channelId": w.lounge, "action": action, "e2ee": 1});
    // Leave, and straight back on the gateway, with no new token: the removal's first call is on
    // its way; nothing after it is made.
    send_json(&mut carol, &state_update("leave")).await;
    for _ in 0..200 {
        if w.state.gateway.voice_connection(&w.lounge, &w.member.0).await.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    send_json(&mut carol, &state_update("join")).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let removed = w.fake.lock().unwrap().removed.clone();
    assert!(removed.len() <= 1, "the removal went on after the join: {removed:?}");
    assert!(w.state.gateway.voice_connection(&w.lounge, &w.member.0).await.is_some());
}
