mod search;

pub use search::search_server_messages;

use axum::{
    extract::{rejection::JsonRejection, Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::{
    with_attachments, Message, MessageWithAttachments, PageQuery, PaginatedResponse, Reaction,
};
use crate::sending::{self, Sent};
use crate::AppState;

#[derive(Deserialize)]
pub struct ReactionQuery {
    /// Comma-separated message ids.
    ids: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    content: String,
    #[serde(default)]
    attachment_ids: Vec<String>,
    #[serde(default, deserialize_with = "sending::lenient_nonce")]
    nonce: Option<String>,
}

/// POST /api/channels/{channelId}/messages
///
/// Sends as the gateway's `send_message` does, for a client without a socket (a reply from a
/// notification): 201 with the message as history gives it, sent to the channel. A nonce sent in
/// the last two minutes stores nothing and answers 200 with that message. 400 for an unreadable
/// or refused message, 403 outside the channel's server, 404 for an unknown channel.
pub async fn send_message(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    body: Result<Json<SendMessageRequest>, JsonRejection>,
) -> AppResult<(StatusCode, Json<MessageWithAttachments>)> {
    let Json(body) = body.map_err(|e| AppError::bad_request(e.body_text()))?;
    let sent = sending::send(
        &state,
        &user.id,
        channel_id,
        body.content,
        body.attachment_ids,
        body.nonce,
    )
    .await
    .map_err(|refused| AppError::new(refused.status, refused.message))?;
    Ok(match sent {
        Sent::New(message) => (StatusCode::CREATED, Json(message)),
        Sent::Again(message) => (StatusCode::OK, Json(message)),
    })
}

/// A page of a channel's messages, with their reactions, so a client shows them together: a
/// second request for the reactions would add a round trip, and reactions arriving after the
/// messages grow rows that are already on screen.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagesPage {
    #[serde(flatten)]
    page: PaginatedResponse<MessageWithAttachments>,
    reactions: Vec<Reaction>,
}

/// The reactions to the messages `ids`, read in one query.
async fn reactions_for(db: &SqlitePool, ids: &[&str]) -> sqlx::Result<Vec<Reaction>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut sql = QueryBuilder::<Sqlite>::new("SELECT * FROM reactions WHERE message_id IN (");
    let mut binds = sql.separated(", ");
    for id in ids {
        binds.push_bind(*id);
    }
    binds.push_unseparated(")");
    sql.build_query_as().fetch_all(db).await
}

/// GET /api/channels/{channelId}/messages
pub async fn list_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<PageQuery>,
) -> AppResult<Json<MessagesPage>> {
    membership::require_channel_access(&state.db, &user.id, &channel_id).await?;
    let page = PaginatedResponse::load(
        &state.db,
        ("messages", "channel_id", &channel_id),
        query.cursor.as_deref(),
        |m: &Message| &m.created_at,
    )
    .await?;
    let ids: Vec<&str> = page.items.iter().map(|m| m.id.as_str()).collect();
    let reactions = reactions_for(&state.db, &ids).await?;
    Ok(Json(MessagesPage {
        page: PaginatedResponse {
            items: with_attachments(&state.db, page.items).await?,
            cursor: page.cursor,
            has_more: page.has_more,
        },
        reactions,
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
    Ok(Json(reactions_for(&state.db, &ids).await?))
}
