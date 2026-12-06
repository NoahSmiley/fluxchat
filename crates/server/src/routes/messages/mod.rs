mod search;

pub use search::search_server_messages;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::collections::HashMap;
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::AppResult;
use crate::membership;
use crate::models::{Attachment, Message, PageQuery, PaginatedResponse, Reaction};
use crate::AppState;

#[derive(Serialize)]
pub struct MessageWithAttachments {
    #[serde(flatten)]
    message: Message,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
pub struct ReactionQuery {
    /// Comma-separated message ids.
    ids: Option<String>,
}

/// Pairs each message with its attachments, loaded in one query.
async fn with_attachments(
    db: &SqlitePool,
    messages: Vec<Message>,
) -> sqlx::Result<Vec<MessageWithAttachments>> {
    let mut by_message: HashMap<String, Vec<Attachment>> = HashMap::new();
    if !messages.is_empty() {
        let mut query =
            QueryBuilder::<Sqlite>::new("SELECT * FROM attachments WHERE message_id IN (");
        let mut ids = query.separated(", ");
        for message in &messages {
            ids.push_bind(&message.id);
        }
        ids.push_unseparated(")");
        for attachment in query.build_query_as::<Attachment>().fetch_all(db).await? {
            if let Some(message_id) = attachment.message_id.clone() {
                by_message.entry(message_id).or_default().push(attachment);
            }
        }
    }

    Ok(messages
        .into_iter()
        .map(|message| MessageWithAttachments {
            attachments: by_message.remove(&message.id).unwrap_or_default(),
            message,
        })
        .collect())
}

/// GET /api/channels/{channelId}/messages
pub async fn list_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<PageQuery>,
) -> AppResult<Json<PaginatedResponse<MessageWithAttachments>>> {
    membership::require_channel_access(&state.db, &user.id, &channel_id).await?;
    let page = PaginatedResponse::load(
        &state.db,
        ("messages", "channel_id", &channel_id),
        query.cursor.as_deref(),
        |m: &Message| &m.created_at,
    )
    .await?;
    Ok(Json(PaginatedResponse {
        items: with_attachments(&state.db, page.items).await?,
        cursor: page.cursor,
        has_more: page.has_more,
    }))
}

/// GET /api/messages/reactions?ids=a,b,c
///
/// 403 unless the caller belongs to the server of every channel the messages are in. A message
/// that doesn't exist (deleted meanwhile) has no reactions.
pub async fn get_reactions(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Query(query): Query<ReactionQuery>,
) -> AppResult<Json<Vec<Reaction>>> {
    let ids: Vec<&str> = query
        .ids
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .filter(|id| !id.is_empty())
        .collect();
    if ids.is_empty() {
        return Ok(Json(Vec::new()));
    }

    let mut channels =
        QueryBuilder::<Sqlite>::new("SELECT DISTINCT channel_id FROM messages WHERE id IN (");
    let mut binds = channels.separated(", ");
    for id in &ids {
        binds.push_bind(*id);
    }
    binds.push_unseparated(")");
    let channel_ids: Vec<String> = channels.build_query_scalar().fetch_all(&state.db).await?;
    for channel_id in &channel_ids {
        membership::require_channel_access(&state.db, &user.id, channel_id).await?;
    }

    let mut sql = QueryBuilder::<Sqlite>::new("SELECT * FROM reactions WHERE message_id IN (");
    let mut binds = sql.separated(", ");
    for id in ids {
        binds.push_bind(id);
    }
    binds.push_unseparated(")");
    Ok(Json(sql.build_query_as().fetch_all(&state.db).await?))
}
