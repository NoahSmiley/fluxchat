use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::AppState;

const SOUND_COLUMNS: &str = r#"s.id, s.server_id, s.name, s.emoji, s.audio_attachment_id,
    a.filename AS audio_filename, s.volume, s.created_by,
    COALESCE(u.username, 'Unknown') AS creator_username, s.created_at"#;
const SOUND_JOINS: &str = r#"FROM soundboard_sounds s
    JOIN attachments a ON a.id = s.audio_attachment_id
    LEFT JOIN "user" u ON u.id = s.created_by"#;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Sound {
    id: String,
    server_id: String,
    name: String,
    emoji: Option<String>,
    audio_attachment_id: String,
    audio_filename: String,
    volume: f64,
    created_by: String,
    creator_username: String,
    created_at: String,
    /// Whether the requesting user has favorited it.
    favorited: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSoundRequest {
    name: String,
    emoji: Option<String>,
    audio_attachment_id: String,
    volume: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSoundRequest {
    name: String,
    emoji: Option<String>,
    volume: f64,
}

fn required_name(name: &str) -> AppResult<&str> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::bad_request("Name is required"));
    }
    Ok(name)
}

/// The sound with `favorited` false, as returned after creating or editing it.
async fn fetch_sound(db: &sqlx::SqlitePool, sound_id: &str) -> sqlx::Result<Option<Sound>> {
    sqlx::query_as(&format!(
        "SELECT {SOUND_COLUMNS}, FALSE AS favorited {SOUND_JOINS} WHERE s.id = ?"
    ))
    .bind(sound_id)
    .fetch_optional(db)
    .await
}

/// GET /api/servers/{serverId}/soundboard
pub async fn list_sounds(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<Sound>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let sounds = sqlx::query_as(&format!(
        "SELECT {SOUND_COLUMNS}, sf.user_id IS NOT NULL AS favorited {SOUND_JOINS}
         LEFT JOIN soundboard_favorites sf ON sf.sound_id = s.id AND sf.user_id = ?
         WHERE s.server_id = ?
         ORDER BY s.created_at ASC"
    ))
    .bind(&user.id)
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(sounds))
}

/// POST /api/servers/{serverId}/soundboard. The audio must be one of the caller's uploads.
pub async fn create_sound(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<CreateSoundRequest>,
) -> AppResult<(StatusCode, Json<Sound>)> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let name = required_name(&body.name)?;

    let owns_audio: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM attachments WHERE id = ? AND uploader_id = ?)",
    )
    .bind(&body.audio_attachment_id)
    .bind(&user.id)
    .fetch_one(&state.db)
    .await?;
    if !owns_audio {
        return Err(AppError::bad_request("Invalid audio attachment"));
    }

    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO soundboard_sounds (id, server_id, name, emoji, audio_attachment_id, volume, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&server_id)
    .bind(name)
    .bind(&body.emoji)
    .bind(&body.audio_attachment_id)
    .bind(body.volume.clamp(0.0, 1.0))
    .bind(&user.id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&state.db)
    .await
    .map_err(|e| failed("Failed to create sound", e))?;
    let details = (body.emoji.as_deref())
        .filter(|emoji| !emoji.is_empty())
        .map(|emoji| json!({ "emoji": emoji }));
    let target = Target::new("sound", &id, name);
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::SoundCreate,
        target,
        details,
    )
    .await;

    let sound = fetch_sound(&state.db, &id)
        .await?
        .ok_or(AppError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok((StatusCode::CREATED, Json(sound)))
}

/// PATCH /api/servers/{serverId}/soundboard/{soundId}
pub async fn update_sound(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, sound_id)): Path<(String, String)>,
    Json(body): Json<UpdateSoundRequest>,
) -> AppResult<Json<Sound>> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let name = required_name(&body.name)?;
    let volume = body.volume.clamp(0.0, 1.0);
    // What it was, for the record only: the edit goes ahead without it.
    let before: Option<(String, Option<String>, f64)> = sqlx::query_as(
        "SELECT name, emoji, volume FROM soundboard_sounds WHERE id = ? AND server_id = ?",
    )
    .bind(&sound_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await
    .unwrap_or_else(|e| {
        tracing::warn!("Reading sound {sound_id} before its edit: {e}");
        None
    });

    sqlx::query("UPDATE soundboard_sounds SET name = ?, emoji = ?, volume = ? WHERE id = ? AND server_id = ?")
        .bind(name)
        .bind(&body.emoji)
        .bind(volume)
        .bind(&sound_id)
        .bind(&server_id)
        .execute(&state.db)
        .await
        .map_err(|e| failed("Failed to update sound", e))?;
    if let Some((old_name, old_emoji, old_volume)) = before {
        let mut changes = audit::Changes::new();
        audit::change(&mut changes, "name", old_name.as_str(), name);
        audit::change(&mut changes, "emoji", old_emoji, body.emoji.clone());
        audit::change(&mut changes, "volume", old_volume, volume);
        if !changes.is_empty() {
            let target = Target::new("sound", &sound_id, &old_name);
            let action = Action::SoundUpdate;
            audit::record(
                &state.db,
                &server_id,
                &user.id,
                action,
                target,
                Some(changes.into()),
            )
            .await;
        }
    }

    fetch_sound(&state.db, &sound_id)
        .await?
        .map(Json)
        .ok_or(AppError::Status(StatusCode::NOT_FOUND))
}

/// DELETE /api/servers/{serverId}/soundboard/{soundId}
pub async fn delete_sound(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, sound_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let deleted: Option<String> = sqlx::query_scalar(
        "DELETE FROM soundboard_sounds WHERE id = ? AND server_id = ? RETURNING name",
    )
    .bind(&sound_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?;
    if let Some(name) = deleted {
        let target = Target::new("sound", &sound_id, &name);
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::SoundDelete,
            target,
            None,
        )
        .await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// POST /api/servers/{serverId}/soundboard/{soundId}/favorite
pub async fn favorite_sound(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, sound_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    sqlx::query("INSERT OR IGNORE INTO soundboard_favorites (user_id, sound_id, created_at) VALUES (?, ?, ?)")
        .bind(&user.id)
        .bind(&sound_id)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/servers/{serverId}/soundboard/{soundId}/favorite
pub async fn unfavorite_sound(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((_server_id, sound_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM soundboard_favorites WHERE user_id = ? AND sound_id = ?")
        .bind(&user.id)
        .bind(&sound_id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn failed(message: &'static str, err: sqlx::Error) -> AppError {
    tracing::error!("{message}: {err}");
    AppError::new(StatusCode::INTERNAL_SERVER_ERROR, message)
}
