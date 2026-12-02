use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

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
