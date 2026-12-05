use axum::{
    extract::{Path, Query, State},
    Json,
};
use flux_shared::constants::MESSAGE_PAGE_SIZE;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use super::dm_participants;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::{DmMessage, PaginatedResponse};
use crate::AppState;

/// DM search happens on the client, which alone can decrypt; the server only
/// hands over the most recent messages to search through.
const SEARCH_WINDOW: i64 = 500;

#[derive(Deserialize)]
pub struct DmMessageQuery {
    cursor: Option<String>,
}

#[derive(Deserialize)]
pub struct DmSearchQuery {
    q: Option<String>,
}

#[derive(Serialize)]
pub struct DmSearchResults {
    items: Vec<DmMessage>,
}

async fn require_participant(
    db: &sqlx::SqlitePool,
    dm_channel_id: &str,
    user_id: &str,
) -> AppResult<()> {
    match dm_participants(db, dm_channel_id).await? {
        Some((user1, user2)) if user1 == user_id || user2 == user_id => Ok(()),
        _ => Err(AppError::forbidden("Not a participant")),
    }
}

/// GET /api/dms/{dmChannelId}/messages
pub async fn list_dm_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(dm_channel_id): Path<String>,
    Query(query): Query<DmMessageQuery>,
) -> AppResult<Json<PaginatedResponse<DmMessage>>> {
    require_participant(&state.db, &dm_channel_id, &user.id).await?;

    // Two statements for the reason in routes/messages: an OR on the cursor would read every
    // newer message of the conversation before the page.
    let rows: Vec<DmMessage> = match &query.cursor {
        Some(cursor) => sqlx::query_as(
            "SELECT * FROM dm_messages WHERE dm_channel_id = ? AND created_at < ?
             ORDER BY created_at DESC LIMIT ?",
        )
        .bind(&dm_channel_id)
        .bind(cursor)
        .bind(MESSAGE_PAGE_SIZE + 1),
        None => sqlx::query_as(
            "SELECT * FROM dm_messages WHERE dm_channel_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(&dm_channel_id)
        .bind(MESSAGE_PAGE_SIZE + 1),
    }
    .fetch_all(&state.db)
    .await?;

    Ok(Json(PaginatedResponse::from_newest_first(
        rows,
        MESSAGE_PAGE_SIZE,
        |m| &m.created_at,
    )))
}

/// GET /api/dms/{dmChannelId}/messages/search?q=...
///
/// Returns the latest messages, oldest first, for the client to decrypt and search.
pub async fn search_dm_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(dm_channel_id): Path<String>,
    Query(query): Query<DmSearchQuery>,
) -> AppResult<Json<DmSearchResults>> {
    if query.q.as_deref().is_none_or(|q| q.trim().is_empty()) {
        return Err(AppError::bad_request("Missing query"));
    }
    require_participant(&state.db, &dm_channel_id, &user.id).await?;

    let mut items: Vec<DmMessage> = sqlx::query_as(
        "SELECT * FROM dm_messages WHERE dm_channel_id = ? ORDER BY created_at DESC LIMIT ?",
    )
    .bind(&dm_channel_id)
    .bind(SEARCH_WINDOW)
    .fetch_all(&state.db)
    .await?;
    items.reverse();
    Ok(Json(DmSearchResults { items }))
}
