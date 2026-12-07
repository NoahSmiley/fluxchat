//! A channel's pinned messages (pinning itself goes over the gateway: ws::handler::pins).

use axum::{
    extract::{Path, State},
    Json,
};
use std::sync::Arc;

use super::{with_attachments, MessageWithAttachments};
use crate::auth::AuthUser;
use crate::error::AppResult;
use crate::membership;
use crate::models::{Message, MAX_PINS};
use crate::AppState;

/// GET /api/channels/{channelId}/pins: the channel's pinned messages with their attachments,
/// the latest pin first. Members only.
pub async fn list_pins(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
) -> AppResult<Json<Vec<MessageWithAttachments>>> {
    membership::require_channel_access(&state.db, &user.id, &channel_id).await?;
    let mut pinned: Vec<Message> = sqlx::query_as(
        "SELECT * FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL
         ORDER BY pinned_at DESC LIMIT ?",
    )
    .bind(&channel_id)
    .bind(MAX_PINS)
    .fetch_all(&state.db)
    .await?;
    // A pinned poll shows as the reader may see it (crate::polls::attach).
    crate::polls::attach(&state.db, &user.id, &mut pinned).await?;
    Ok(Json(with_attachments(&state.db, pinned).await?))
}
