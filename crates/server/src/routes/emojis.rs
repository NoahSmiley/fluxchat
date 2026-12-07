use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::profile_images;
use crate::AppState;

const MAX_EMOJI_NAME_LENGTH: usize = 32;
const MAX_EMOJI_IMAGE_BYTES: i64 = 256 * 1024;

const SELECT_EMOJI: &str = r#"
    SELECT ce.id, ce.server_id, ce.name, ce.attachment_id, ce.filename, ce.uploader_id,
           COALESCE(u.username, 'Unknown') AS uploader_username,
           u.image AS uploader_image,
           ce.created_at
    FROM custom_emojis ce
    JOIN "user" u ON u.id = ce.uploader_id"#;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CustomEmoji {
    id: String,
    server_id: String,
    name: String,
    attachment_id: String,
    filename: String,
    uploader_id: String,
    uploader_username: String,
    uploader_image: Option<String>,
    created_at: String,
}

impl CustomEmoji {
    /// The uploader's avatar as a URL on `public_url`.
    fn with_public_image(self, public_url: &str) -> Self {
        Self {
            uploader_image: profile_images::public(public_url, self.uploader_image),
            ..self
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEmojiRequest {
    name: String,
    attachment_id: String,
}

/// GET /api/servers/{serverId}/emojis
pub async fn list_emojis(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<CustomEmoji>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let emojis: Vec<CustomEmoji> = sqlx::query_as(&format!(
        "{SELECT_EMOJI} WHERE ce.server_id = ? ORDER BY ce.created_at ASC"
    ))
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    let public_url = &state.config.public_url;
    Ok(Json(
        emojis
            .into_iter()
            .map(|emoji| emoji.with_public_image(public_url))
            .collect(),
    ))
}

/// POST /api/servers/{serverId}/emojis. The image must be one of the caller's uploads.
pub async fn create_emoji(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<CreateEmojiRequest>,
) -> AppResult<(StatusCode, Json<CustomEmoji>)> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;

    let name = body.name.trim();
    let valid_name = !name.is_empty()
        && name.len() <= MAX_EMOJI_NAME_LENGTH
        && name.chars().all(|c| c.is_alphanumeric() || c == '_');
    if !valid_name {
        return Err(AppError::bad_request(
            "Name must be 1-32 alphanumeric/underscore characters",
        ));
    }

    let (attachment_id, filename, content_type, size) = sqlx::query_as::<
        _,
        (String, String, String, i64),
    >(
        "SELECT id, filename, content_type, size FROM attachments WHERE id = ? AND uploader_id = ?",
    )
    .bind(&body.attachment_id)
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::bad_request("Invalid attachment"))?;
    if !content_type.starts_with("image/") {
        return Err(AppError::bad_request("Attachment must be an image"));
    }
    if size > MAX_EMOJI_IMAGE_BYTES {
        return Err(AppError::bad_request("Image must be 256KB or smaller"));
    }

    let id = uuid::Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO custom_emojis (id, server_id, name, attachment_id, filename, uploader_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&server_id)
    .bind(name)
    .bind(&attachment_id)
    .bind(&filename)
    .bind(&user.id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&state.db)
    .await;
    if let Err(e) = inserted {
        tracing::error!("Creating custom emoji: {e}");
        // A taken name has always been reported as a 500 with this message.
        let message = match &e {
            sqlx::Error::Database(db) if db.is_unique_violation() => {
                "An emoji with that name already exists in this server"
            }
            _ => "Failed to create emoji",
        };
        return Err(AppError::new(StatusCode::INTERNAL_SERVER_ERROR, message));
    }
    let target = Target::new("emoji", &id, name);
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::EmojiCreate,
        target,
        None,
    )
    .await;

    let emoji = sqlx::query_as::<_, CustomEmoji>(&format!("{SELECT_EMOJI} WHERE ce.id = ?"))
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(AppError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok((
        StatusCode::CREATED,
        Json(emoji.with_public_image(&state.config.public_url)),
    ))
}

/// DELETE /api/servers/{serverId}/emojis/{emojiId}
pub async fn delete_emoji(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, emoji_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let deleted: Option<String> = sqlx::query_scalar(
        "DELETE FROM custom_emojis WHERE id = ? AND server_id = ? RETURNING name",
    )
    .bind(&emoji_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?;
    if let Some(name) = deleted {
        let target = Target::new("emoji", &emoji_id, &name);
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::EmojiDelete,
            target,
            None,
        )
        .await;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct StandardEmoji {
    emoji: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmojiFavorites {
    standard: Vec<String>,
    custom_ids: Vec<String>,
}

/// GET /api/me/emoji-favorites, most recent first.
pub async fn list_emoji_favorites(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<EmojiFavorites>> {
    let standard = sqlx::query_scalar(
        "SELECT emoji FROM standard_emoji_favorites WHERE user_id = ? ORDER BY created_at DESC",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    let custom_ids = sqlx::query_scalar(
        "SELECT emoji_id FROM custom_emoji_favorites WHERE user_id = ? ORDER BY created_at DESC",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(EmojiFavorites {
        standard,
        custom_ids,
    }))
}

/// POST /api/me/emoji-favorites/standard
pub async fn add_standard_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<StandardEmoji>,
) -> AppResult<StatusCode> {
    sqlx::query("INSERT OR IGNORE INTO standard_emoji_favorites (user_id, emoji, created_at) VALUES (?, ?, ?)")
        .bind(&user.id)
        .bind(&body.emoji)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/me/emoji-favorites/standard
pub async fn remove_standard_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<StandardEmoji>,
) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM standard_emoji_favorites WHERE user_id = ? AND emoji = ?")
        .bind(&user.id)
        .bind(&body.emoji)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// POST /api/me/emoji-favorites/custom/{emojiId}
pub async fn add_custom_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(emoji_id): Path<String>,
) -> AppResult<StatusCode> {
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM custom_emojis WHERE id = ?)")
            .bind(&emoji_id)
            .fetch_one(&state.db)
            .await?;
    if !exists {
        return Err(AppError::not_found("Emoji not found"));
    }

    sqlx::query("INSERT OR IGNORE INTO custom_emoji_favorites (user_id, emoji_id, created_at) VALUES (?, ?, ?)")
        .bind(&user.id)
        .bind(&emoji_id)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/me/emoji-favorites/custom/{emojiId}
pub async fn remove_custom_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(emoji_id): Path<String>,
) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM custom_emoji_favorites WHERE user_id = ? AND emoji_id = ?")
        .bind(&user.id)
        .bind(&emoji_id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
