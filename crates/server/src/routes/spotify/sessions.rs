//! Group listening sessions: one per voice channel, with a shared queue of
//! Spotify or YouTube tracks. Playback itself is synchronized over the gateway.

use axum::{
    extract::{Path, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership::{channel_server_members, require_channel_access};
use crate::models::{ListeningSession, QueueItem};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    voice_channel_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddToQueueRequest {
    track_uri: String,
    track_name: String,
    track_artist: String,
    track_album: Option<String>,
    track_image_url: Option<String>,
    track_duration_ms: i64,
    #[serde(default = "crate::models::default_track_source")]
    source: String,
}

/// The session's voice channel, after checking the caller belongs to its server.
async fn session_channel(state: &AppState, user_id: &str, session_id: &str) -> AppResult<String> {
    let channel: Option<String> =
        sqlx::query_scalar(r#"SELECT voice_channel_id FROM "listening_sessions" WHERE id = ?"#)
            .bind(session_id)
            .fetch_optional(&state.db)
            .await?;
    let channel = channel.ok_or_else(|| AppError::not_found("Session not found"))?;
    require_channel_access(&state.db, user_id, &channel).await?;
    Ok(channel)
}

/// Session events go only to the members of the server that owns the channel.
async fn notify_server(
    state: &AppState,
    voice_channel_id: &str,
    event: &ServerEvent,
) -> AppResult<()> {
    let members = channel_server_members(&state.db, voice_channel_id).await?;
    state.gateway.send_to_users(&members, event, None).await;
    Ok(())
}

/// POST /api/spotify/sessions. Returns the channel's existing session if it has one.
pub async fn create_session(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(body): Json<CreateSessionRequest>,
) -> AppResult<Json<Value>> {
    require_channel_access(&state.db, &user.id, &body.voice_channel_id).await?;
    let existing: Option<String> =
        sqlx::query_scalar(r#"SELECT id FROM "listening_sessions" WHERE voice_channel_id = ?"#)
            .bind(&body.voice_channel_id)
            .fetch_optional(&state.db)
            .await?;
    if let Some(id) = existing {
        return Ok(Json(json!({ "sessionId": id, "existing": true })));
    }

    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "listening_sessions"
             (id, voice_channel_id, host_user_id, current_track_position_ms, is_playing, created_at, updated_at)
           VALUES (?, ?, ?, 0, 0, ?, ?)"#,
    )
    .bind(&id)
    .bind(&body.voice_channel_id)
    .bind(&user.id)
    .bind(&now)
    .bind(&now)
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "sessionId": id })))
}

/// GET /api/spotify/sessions/channel/{voiceChannelId}
pub async fn get_session(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(voice_channel_id): Path<String>,
) -> AppResult<Json<Value>> {
    require_channel_access(&state.db, &user.id, &voice_channel_id).await?;
    let session: Option<ListeningSession> =
        sqlx::query_as(r#"SELECT * FROM "listening_sessions" WHERE voice_channel_id = ?"#)
            .bind(&voice_channel_id)
            .fetch_optional(&state.db)
            .await?;
    let Some(session) = session else {
        return Ok(Json(json!({ "session": null, "queue": [] })));
    };

    let queue: Vec<QueueItem> = sqlx::query_as(
        r#"SELECT * FROM "session_queue" WHERE session_id = ? ORDER BY position ASC"#,
    )
    .bind(&session.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!({ "session": session, "queue": queue })))
}

/// POST /api/spotify/sessions/{sessionId}/queue
pub async fn add_to_queue(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(body): Json<AddToQueueRequest>,
) -> AppResult<Json<Value>> {
    let voice_channel_id = session_channel(&state, &user.id, &session_id).await?;

    // Position is assigned in the INSERT itself so concurrent adds can't collide.
    let item: QueueItem = sqlx::query_as(
        r#"INSERT INTO "session_queue"
             (id, session_id, track_uri, track_name, track_artist, track_album, track_image_url,
              track_duration_ms, added_by_user_id, position, created_at, source)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, COALESCE(MAX(position), -1) + 1, ?10, ?11
           FROM "session_queue" WHERE session_id = ?2
           RETURNING *"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&session_id)
    .bind(&body.track_uri)
    .bind(&body.track_name)
    .bind(&body.track_artist)
    .bind(&body.track_album)
    .bind(&body.track_image_url)
    .bind(body.track_duration_ms)
    .bind(&user.id)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(&body.source)
    .fetch_one(&state.db)
    .await?;

    let item_id = item.id.clone();
    let event = ServerEvent::SpotifyQueueUpdate {
        session_id,
        voice_channel_id: voice_channel_id.clone(),
        queue_item: item,
    };
    notify_server(&state, &voice_channel_id, &event).await?;
    Ok(Json(json!({ "id": item_id })))
}

/// DELETE /api/spotify/sessions/{sessionId}/queue/{itemId}
pub async fn remove_from_queue(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path((session_id, item_id)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let voice_channel_id = session_channel(&state, &user.id, &session_id).await?;
    sqlx::query(r#"DELETE FROM "session_queue" WHERE id = ? AND session_id = ?"#)
        .bind(&item_id)
        .bind(&session_id)
        .execute(&state.db)
        .await?;

    let event = ServerEvent::SpotifyQueueRemove {
        session_id,
        voice_channel_id: voice_channel_id.clone(),
        item_id,
    };
    notify_server(&state, &voice_channel_id, &event).await?;
    Ok(Json(json!({ "success": true })))
}

/// DELETE /api/spotify/sessions/{sessionId}/end. Host only.
pub async fn delete_session(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
) -> AppResult<Json<Value>> {
    let session: Option<ListeningSession> =
        sqlx::query_as(r#"SELECT * FROM "listening_sessions" WHERE id = ?"#)
            .bind(&session_id)
            .fetch_optional(&state.db)
            .await?;
    let session = session
        .filter(|s| s.host_user_id == user.id)
        .ok_or_else(|| AppError::forbidden("Not the host"))?;

    sqlx::query(r#"DELETE FROM "listening_sessions" WHERE id = ?"#)
        .bind(&session_id)
        .execute(&state.db)
        .await?;

    let event = ServerEvent::SpotifySessionEnded {
        session_id,
        voice_channel_id: session.voice_channel_id.clone(),
    };
    notify_server(&state, &session.voice_channel_id, &event).await?;
    Ok(Json(json!({ "success": true })))
}
