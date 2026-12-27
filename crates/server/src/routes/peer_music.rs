//! What main asks of a server whose music its rooms play (crate::music::remote is main's side):
//! the same searches, tracks and streams it gives its own rooms (routes::music). Every route takes
//! main's key and nobody else's (crate::peers::FromMain).

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::music::remote::{Sync, Synced};
use crate::music::requests::Filed;
use crate::music::room::{Entry, Source};
use crate::peers::FromMain;
use crate::routes::music::{self, Delivered, GuestStreamRequest};
use crate::AppState;

/// POST /api/peer/music/sync: main's rooms that play from here, and where their tracks stand.
pub async fn sync(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<Sync>) -> Json<Synced> {
    state.music.guests.replace(body.rooms);
    Json(state.music.news_of_guests())
}

#[derive(Deserialize)]
pub struct SearchBody {
    q: String,
}

/// POST /api/peer/music/search
pub async fn search(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<SearchBody>) -> Json<Value> {
    Json(music::library_tracks(&state, &body.q))
}

/// POST /api/peer/music/youtube
pub async fn youtube(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<SearchBody>) -> AppResult<Json<Value>> {
    Ok(Json(music::youtube_videos(&state, &body.q).await?))
}

#[derive(Deserialize)]
pub struct EntryBody {
    source: Source,
    id: String,
}

/// POST /api/peer/music/entry: a track or a video as a queue's entry.
pub async fn entry(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<EntryBody>) -> AppResult<Json<Entry>> {
    Ok(Json(music::new_entry(&state, body.source, &body.id).await?))
}

/// POST /api/peer/music/stream: a URL here for one listener of a room of main's.
pub async fn stream(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<GuestStreamRequest>) -> AppResult<Json<Delivered>> {
    let entry = body
        .room
        .up(&body.entry_id)
        .map(|(entry, _)| entry.clone())
        .filter(|entry| state.music.is_ours(entry))
        .ok_or_else(|| AppError::new(StatusCode::CONFLICT, "That track isn't up"))?;
    let channel_id = body.room.channel_id.clone();
    state.music.guests.put(body.room);
    Ok(Json(music::deliver(&state, channel_id, &entry, body.user_id, body.quality, body.can_opus)))
}

#[derive(Deserialize)]
pub struct RequestBody {
    artist: String,
    title: String,
}

/// POST /api/peer/music/request: asks for a song's album in the library here.
pub async fn request(_: FromMain, State(state): State<Arc<AppState>>, Json(body): Json<RequestBody>) -> AppResult<Json<Filed>> {
    Ok(Json(music::file_request(&state, &body.artist, &body.title).await?))
}
