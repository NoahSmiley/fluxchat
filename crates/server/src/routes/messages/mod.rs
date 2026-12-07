mod jump;
mod pins;
mod search;

pub use pins::list_pins;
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
use crate::models::{Message, PaginatedResponse, Reaction};
// The history item and its loader live in models (crate::sending answers with them too).
pub(crate) use crate::models::{with_attachments, MessageWithAttachments};
use crate::profile_images;
use crate::sending::{self, Outgoing, Sent};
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
    let outgoing = Outgoing {
        channel_id,
        content: body.content,
        attachment_ids: body.attachment_ids,
        poll: None,
    };
    let sent = sending::send(&state, &user.id, outgoing, body.nonce)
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

/// GET /api/channels/{channelId}/messages[?cursor=|?back_to=|?after=]
///
/// Pages of 50, newest first by `cursor`; with `back_to` the history back to a message
/// (jump::load_back_to); or with `after` (a `createdAt`), catching up: the up to 100 messages
/// newer than it, oldest first, `cursor` then being the newest one's `createdAt` to pass as the
/// next `after`. `after` goes alone (400 with `cursor` or `back_to`).
pub async fn list_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<jump::HistoryQuery>,
) -> AppResult<Json<MessagesPage>> {
    fn created_at(message: &Message) -> &str {
        &message.created_at
    }
    membership::require_channel_access(&state.db, &user.id, &channel_id).await?;
    let cursor = query.cursor.as_deref();
    if query.after.is_some() && (cursor.is_some() || query.back_to.is_some()) {
        return Err(AppError::bad_request("Pass cursor or after, not both"));
    }
    let table = ("messages", "channel_id", channel_id.as_str());
    let mut page = if let Some(after) = query.after.as_deref() {
        PaginatedResponse::load_after(&state.db, table, after, created_at).await?
    } else if let Some(back_to) = query.back_to.as_deref() {
        jump::load_back_to(&state.db, &channel_id, cursor, back_to).await?
    } else {
        PaginatedResponse::load(&state.db, table, cursor, created_at).await?
    };
    crate::polls::attach(&state.db, &user.id, &mut page.items).await?;
    let ids: Vec<&str> = page.items.iter().map(|m| m.id.as_str()).collect();
    let reactions = reactions_for(&state.db, &ids).await?;
    // The threads its messages started, for the line under each.
    let mut threads = crate::threads::started_by(&state.db, &ids).await?;
    let mut items = with_attachments(&state.db, page.items).await?;
    for item in &mut items {
        item.thread = threads.remove(&item.message.id);
    }
    Ok(Json(MessagesPage {
        page: PaginatedResponse {
            items,
            cursor: page.cursor,
            has_more: page.has_more,
        },
        reactions,
    }))
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ChannelName {
    id: String,
    name: String,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct Sender {
    id: String,
    username: String,
    image: Option<String>,
}

/// One message with what showing it alone takes (a notification on the phone).
#[derive(Serialize)]
pub struct MessageView {
    message: MessageWithAttachments,
    reactions: Vec<Reaction>,
    channel: ChannelName,
    sender: Sender,
}

/// GET /api/messages/{messageId}
///
/// The message as history gives it (a poll as the caller may see it, the thread it started), its
/// reactions, its channel's name and its sender. 404 for a message outside the caller's channels,
/// as for one that doesn't exist.
pub async fn get_message(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(message_id): Path<String>,
) -> AppResult<Json<MessageView>> {
    let not_found = || AppError::not_found("Message not found");
    let found: Option<Message> = sqlx::query_as("SELECT * FROM messages WHERE id = ?")
        .bind(&message_id)
        .fetch_optional(&state.db)
        .await?;
    let found = found.ok_or_else(not_found)?;
    if membership::can_access_channel(&state.db, &user.id, &found.channel_id).await? != Some(true) {
        return Err(not_found());
    }
    let mut found = vec![found];
    crate::polls::attach(&state.db, &user.id, &mut found).await?;
    let mut message = with_attachments(&state.db, found)
        .await?
        .pop()
        .ok_or_else(not_found)?;
    message.thread = crate::threads::started_by(&state.db, &[message_id.as_str()])
        .await?
        .remove(&message_id);
    let channel_id = &message.message.channel_id;
    let channel: ChannelName = sqlx::query_as("SELECT id, name FROM channels WHERE id = ?")
        .bind(channel_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(not_found)?;
    let sender: Sender = sqlx::query_as(r#"SELECT id, username, image FROM "user" WHERE id = ?"#)
        .bind(&message.message.sender_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(not_found)?;
    let reactions = reactions_for(&state.db, &[message_id.as_str()]).await?;
    Ok(Json(MessageView {
        message,
        reactions,
        channel,
        sender: Sender {
            image: profile_images::public(&state.config.public_url, sender.image),
            ..sender
        },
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
