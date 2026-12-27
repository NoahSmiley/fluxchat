//! A stand-in for LiveKit's RoomService, for the tests of who is in a call's rooms and of which
//! voice server a call is on.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use livekit_protocol::{
    DeleteRoomRequest, DeleteRoomResponse, ListParticipantsRequest, ListParticipantsResponse,
    ListRoomsResponse, ParticipantInfo, RemoveParticipantResponse, Room, RoomParticipantIdentity,
};
use prost::Message;
use serde_json::json;

/// A LiveKit with rooms and the people in them, as its RoomService answers, and what it was asked
/// to remove or delete.
#[derive(Default)]
pub struct Fake {
    pub rooms: HashMap<String, Vec<String>>,
    pub removed: Vec<(String, String)>,
    pub deleted: Vec<String>,
    /// How long a removal takes to land, as LiveKit's does while the old session disconnects.
    pub remove_delay: Duration,
    /// It refuses everything, as a server that is up but broken does.
    pub down: bool,
}

pub type Shared = Arc<Mutex<Fake>>;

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
    if fake.lock().unwrap().down {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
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

pub async fn fake_livekit() -> (String, Shared) {
    let fake = Shared::default();
    let app = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, fake)
}
