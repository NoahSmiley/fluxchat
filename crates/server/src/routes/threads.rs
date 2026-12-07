//! Threads (crate::threads): starting one from a channel message, listing a server's, reading,
//! renaming and deleting one, and following it.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::audit;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::{Channel, Message, PaginatedResponse};
use crate::routes::messages::{with_attachments, MessageWithAttachments};
use crate::threads::{self, ThreadForUser, MAX_NAME_CHARS};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThreadRequest {
    message_id: String,
    /// The start of the message when absent or blank.
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
pub struct ListThreadsQuery {
    /// Only this channel's threads.
    channel_id: Option<String>,
    /// The archived ones, a page at a time, instead of the active ones.
    #[serde(default)]
    archived: bool,
    /// The cursor of the page before (archived threads only).
    before: Option<String>,
    /// Only threads whose names hold this, in any case.
    q: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateThreadRequest {
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadWithStarter {
    #[serde(flatten)]
    thread: ThreadForUser,
    /// The message it started from; null once that message is deleted.
    starter_message: Option<MessageWithAttachments>,
}

fn name_error() -> AppError {
    AppError::bad_request(format!("Thread name must be 1-{MAX_NAME_CHARS} characters"))
}

/// The thread with whether the caller follows it, and the caller's role in its server: 404 if
/// there is no such thread, 403 unless they belong to its server.
async fn find_for_member(
    state: &AppState,
    thread_id: &str,
    user_id: &str,
) -> AppResult<(ThreadForUser, String)> {
    let found = threads::load_for(&state.db, thread_id, user_id)
        .await?
        .ok_or_else(|| AppError::not_found("Thread not found"))?;
    let role = membership::require_member(&state.db, user_id, &found.thread.server_id).await?;
    Ok((found, role))
}

/// POST /api/channels/{channelId}/threads
///
/// Any member starts a thread from a message in a text channel, one thread per message; the
/// starter follows it. Not from a message in a thread (a thread is a channel of type `thread`),
/// and never in a DM (DMs aren't channels).
pub async fn create_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<CreateThreadRequest>,
) -> AppResult<(StatusCode, Json<ThreadForUser>)> {
    let parent: Channel = sqlx::query_as("SELECT * FROM channels WHERE id = ?")
        .bind(&channel_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("Channel not found"))?;
    membership::require_member(&state.db, &user.id, &parent.server_id).await?;
    if parent.channel_type != "text" {
        return Err(AppError::bad_request(
            "Threads start from messages in text channels",
        ));
    }
    let content: String =
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ? AND channel_id = ?")
            .bind(&body.message_id)
            .bind(&channel_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("Message not found"))?;
    let name = match body.name.as_deref().map(threads::clean_name) {
        Some(name) if !name.is_empty() => name,
        _ => threads::default_name(&content),
    };
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(name_error());
    }

    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, parent_id, position, creator_id, created_at)
         VALUES (?, ?, ?, 'thread', ?, 0, ?, ?)",
    )
    .bind(&id)
    .bind(&parent.server_id)
    .bind(&name)
    .bind(&channel_id)
    .bind(&user.id)
    .bind(&now)
    .execute(&mut *tx)
    .await?;
    let started = sqlx::query(
        "INSERT INTO threads (channel_id, parent_channel_id, starter_message_id, creator_id, created_at, last_message_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&channel_id)
    .bind(&body.message_id)
    .bind(&user.id)
    .bind(&now)
    .bind(&now)
    .execute(&mut *tx)
    .await;
    match started {
        // The starter message is unique: one thread per message.
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                "That message already has a thread",
            ));
        }
        started => started?,
    };
    sqlx::query("INSERT INTO thread_members (thread_id, user_id, joined_at) VALUES (?, ?, ?)")
        .bind(&id)
        .bind(&user.id)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let thread = threads::load(&state.db, &id)
        .await?
        .ok_or_else(|| AppError::not_found("Thread not found"))?;
    threads::watch_with_parent(&state.gateway, &thread).await;
    let event = ServerEvent::ThreadCreated {
        thread: thread.clone(),
    };
    threads::announce_to_members(&state, &thread.server_id, &event).await;
    Ok((
        StatusCode::CREATED,
        Json(ThreadForUser {
            thread,
            following: true,
        }),
    ))
}

/// GET /api/servers/{serverId}/threads?channel_id=&archived=true&before=&q=
///
/// The server's active threads, each with whether the caller follows it, the most recently active
/// first; with `archived`, a page of its archived ones (`cursor` leads to the next). Only one
/// channel's with `channel_id`, and only those whose names hold `q`.
pub async fn list_threads(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Query(query): Query<ListThreadsQuery>,
) -> AppResult<Json<PaginatedResponse<ThreadForUser>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let search = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
    let mut items = threads::list_for(
        &state.db,
        &server_id,
        &user.id,
        threads::ListFilter {
            channel_id: query.channel_id.as_deref(),
            archived: query.archived,
            before: query.before.as_deref(),
            search,
        },
    )
    .await?;
    let page = usize::try_from(threads::ARCHIVED_PAGE).unwrap_or(usize::MAX);
    let has_more = query.archived && items.len() > page;
    if query.archived {
        items.truncate(page);
    }
    let cursor = has_more
        .then(|| items.last().map(|t| t.thread.last_message_at.clone()))
        .flatten();
    Ok(Json(PaginatedResponse {
        items,
        cursor,
        has_more,
    }))
}

/// GET /api/threads/{threadId}
///
/// The thread, whether the caller follows it, and the message it started from.
pub async fn get_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(thread_id): Path<String>,
) -> AppResult<Json<ThreadWithStarter>> {
    let (thread, _) = find_for_member(&state, &thread_id, &user.id).await?;
    let starter: Option<Message> = match &thread.thread.starter_message_id {
        Some(id) => {
            sqlx::query_as("SELECT * FROM messages WHERE id = ?")
                .bind(id)
                .fetch_optional(&state.db)
                .await?
        }
        None => None,
    };
    let starter_message = with_attachments(&state.db, starter.into_iter().collect())
        .await?
        .pop();
    Ok(Json(ThreadWithStarter {
        thread,
        starter_message,
    }))
}

/// PATCH /api/threads/{threadId}
///
/// Its creator or an admin renames it.
pub async fn update_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(thread_id): Path<String>,
    Json(body): Json<UpdateThreadRequest>,
) -> AppResult<Json<ThreadForUser>> {
    let (found, role) = find_for_member(&state, &thread_id, &user.id).await?;
    if found.thread.creator_id != user.id && !membership::is_admin(&role) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }
    let name = threads::clean_name(&body.name);
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(name_error());
    }
    sqlx::query("UPDATE channels SET name = ? WHERE id = ?")
        .bind(&name)
        .bind(&thread_id)
        .execute(&state.db)
        .await?;
    // Its creator renames it freely; an admin renaming someone else's thread is recorded.
    if found.thread.creator_id != user.id {
        let mut changes = audit::Changes::new();
        audit::change(
            &mut changes,
            "name",
            found.thread.name.as_str(),
            name.as_str(),
        );
        if !changes.is_empty() {
            let action = audit::Action::ChannelUpdate;
            audit::record_thread(&state.db, &user.id, action, &found.thread, changes).await;
        }
    }
    let thread = threads::load(&state.db, &thread_id)
        .await?
        .ok_or_else(|| AppError::not_found("Thread not found"))?;
    let event = ServerEvent::ThreadUpdate {
        thread: thread.clone(),
    };
    threads::announce_to_members(&state, &thread.server_id, &event).await;
    Ok(Json(ThreadForUser {
        thread,
        following: found.following,
    }))
}

/// DELETE /api/threads/{threadId}
///
/// Admins delete a thread with its messages (and their rows in the search index).
pub async fn delete_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(thread_id): Path<String>,
) -> AppResult<StatusCode> {
    let (found, role) = find_for_member(&state, &thread_id, &user.id).await?;
    if !membership::is_admin(&role) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }
    crate::db::delete_channel(&state.db, &thread_id).await?;
    let thread = found.thread;
    // An admin deleting a thread someone else started is recorded.
    if thread.creator_id != user.id {
        let action = audit::Action::ChannelDelete;
        let details = audit::Changes::new();
        audit::record_thread(&state.db, &user.id, action, &thread, details).await;
    }
    let event = ServerEvent::ThreadDeleted {
        thread_id,
        parent_channel_id: thread.parent_channel_id,
        server_id: thread.server_id.clone(),
        starter_message_id: thread.starter_message_id,
    };
    threads::announce_to_members(&state, &thread.server_id, &event).await;
    Ok(StatusCode::NO_CONTENT)
}

/// PUT /api/threads/{threadId}/follow
pub async fn follow_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(thread_id): Path<String>,
) -> AppResult<StatusCode> {
    find_for_member(&state, &thread_id, &user.id).await?;
    sqlx::query(
        "INSERT OR IGNORE INTO thread_members (thread_id, user_id, joined_at) VALUES (?, ?, ?)",
    )
    .bind(&thread_id)
    .bind(&user.id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&state.db)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/threads/{threadId}/follow
pub async fn unfollow_thread(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(thread_id): Path<String>,
) -> AppResult<StatusCode> {
    find_for_member(&state, &thread_id, &user.id).await?;
    sqlx::query("DELETE FROM thread_members WHERE thread_id = ? AND user_id = ?")
        .bind(&thread_id)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
