use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Channel;
use crate::voice_servers;
use crate::ws::events::ServerEvent;
use crate::AppState;

const CHANNEL_TYPES: &[&str] = &["text", "voice", "category"];
const MAX_ROOM_NAME_LENGTH: usize = 64;
const MAX_CATEGORY_DEPTH: usize = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelRequest {
    name: String,
    #[serde(rename = "type")]
    channel_type: String,
    bitrate: Option<i64>,
    parent_id: Option<String>,
    #[serde(default)]
    is_room: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateChannelRequest {
    name: Option<String>,
    bitrate: Option<i64>,
    is_locked: Option<bool>,
    /// The voice server its calls go on (crate::voice_servers), by id; null: the default. Admins
    /// only, a room's runner included.
    #[serde(default, deserialize_with = "crate::routes::users::present")]
    voice_server: Option<serde_json::Value>,
    /// The server its music comes from (crate::music::remote), by id; null: the default. Admins
    /// only, too.
    #[serde(default, deserialize_with = "crate::routes::users::present")]
    music_server: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderItem {
    id: String,
    parent_id: Option<String>,
    position: i64,
}

#[derive(Deserialize)]
pub struct ReorderChannelsRequest {
    items: Vec<ReorderItem>,
}

/// Admins manage every channel; a room's creator may also manage that room. Either only while a
/// member of the server (`role` is `None` for someone who left it).
pub(super) fn can_manage(channel: &Channel, user_id: &str, role: Option<&str>) -> bool {
    role.is_some_and(|role| {
        membership::is_admin(role)
            || (channel.is_room == 1 && channel.creator_id.as_deref() == Some(user_id))
    })
}

/// A channel of the server; never a thread (crate::threads), which its own routes manage.
pub(super) async fn find_channel(
    db: &sqlx::SqlitePool,
    server_id: &str,
    channel_id: &str,
) -> sqlx::Result<Option<Channel>> {
    sqlx::query_as("SELECT * FROM channels WHERE id = ? AND server_id = ? AND type != 'thread'")
        .bind(channel_id)
        .bind(server_id)
        .fetch_optional(db)
        .await
}

/// GET /api/servers/{serverId}/channels
///
/// Threads are channels too, but are listed by GET /api/servers/{serverId}/threads: apps from
/// before threads would show them as channels.
pub async fn list_channels(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<Channel>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let channels = sqlx::query_as(
        "SELECT * FROM channels WHERE server_id = ? AND type != 'thread' ORDER BY position ASC, created_at ASC",
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(channels))
}

/// POST /api/servers/{serverId}/channels
///
/// Any member may create a room (a voice channel with a free-form name and no
/// parent); other channels need an admin.
pub async fn create_channel(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<CreateChannelRequest>,
) -> AppResult<(StatusCode, Json<Channel>)> {
    let role = membership::role(&state.db, &user.id, &server_id).await?;
    let name = body.name.trim();
    let mut parent_name = None;
    let (channel_type, parent_id) = if body.is_room {
        if role.is_none() {
            return Err(AppError::forbidden("Not a member of this server"));
        }
        crate::rooms::check_can_open(&state, &server_id, &user.id).await?;
        if name.is_empty() || name.len() > MAX_ROOM_NAME_LENGTH {
            return Err(AppError::bad_request("Room name must be 1-64 characters"));
        }
        ("voice", None)
    } else {
        if !role.as_deref().is_some_and(membership::is_admin) {
            return Err(AppError::forbidden("Insufficient permissions"));
        }
        let channel_type = body.channel_type.as_str();
        if !CHANNEL_TYPES.contains(&channel_type) {
            return Err(AppError::bad_request("Invalid channel type"));
        }
        crate::validation::validate_channel_name(name).map_err(AppError::bad_request)?;
        if let Some(parent_id) = &body.parent_id {
            let parent = find_channel(&state.db, &server_id, parent_id)
                .await?
                .ok_or_else(|| AppError::bad_request("Parent channel not found"))?;
            if parent.channel_type != "category" {
                return Err(AppError::bad_request("Parent must be a category"));
            }
            if channel_type == "category" {
                check_category_depth(&state.db, parent_id).await?;
            }
            parent_name = Some(parent.name);
        }
        (channel_type, body.parent_id.as_deref())
    };

    // After the channels beside it.
    let channel: Channel = sqlx::query_as(
        "INSERT INTO channels (id, server_id, name, type, bitrate, parent_id, position, is_room, creator_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6,
                 (SELECT COALESCE(MAX(position) + 1, 0) FROM channels WHERE server_id = ?2 AND parent_id IS ?6),
                 ?7, ?8, ?9)
         RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&server_id)
    .bind(name)
    .bind(channel_type)
    .bind(body.bitrate.filter(|_| channel_type == "voice"))
    .bind(parent_id)
    .bind(body.is_room)
    .bind(body.is_room.then_some(&user.id))
    .bind(chrono::Utc::now().to_rfc3339())
    .fetch_one(&state.db)
    .await?;
    // Anyone may open a room: only the channels admins make are recorded.
    if !body.is_room {
        let details = parent_name.map(|parent| json!({ "parent": parent }));
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::ChannelCreate,
            Target::channel(&channel),
            details,
        )
        .await;
    }

    state
        .gateway
        .broadcast_all(&ServerEvent::RoomCreated {
            channel: channel.clone(),
        })
        .await;
    if body.is_room {
        // Its opener joins right away, which cancels this; a room nobody ever joins closes.
        let delay = std::time::Duration::from_secs(state.config.room_cleanup_delay_secs);
        state
            .gateway
            .schedule_room_cleanup(channel.id.clone(), delay, state.db.clone())
            .await;
    }
    Ok((StatusCode::CREATED, Json(channel)))
}

/// Rejects a new category under `parent_id` if it would nest too deeply.
async fn check_category_depth(db: &sqlx::SqlitePool, parent_id: &str) -> AppResult<()> {
    let mut depth = 1;
    let mut ancestor = Some(parent_id.to_string());
    while let Some(id) = ancestor {
        depth += 1;
        if depth > MAX_CATEGORY_DEPTH {
            return Err(AppError::bad_request("Maximum category nesting depth is 3"));
        }
        ancestor =
            sqlx::query_scalar::<_, Option<String>>("SELECT parent_id FROM channels WHERE id = ?")
                .bind(&id)
                .fetch_optional(db)
                .await?
                .flatten();
    }
    Ok(())
}

/// PATCH /api/servers/{serverId}/channels/{channelId}
pub async fn update_channel(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
    Json(body): Json<UpdateChannelRequest>,
) -> AppResult<Json<Channel>> {
    let role = membership::role(&state.db, &user.id, &server_id).await?;
    let channel = find_channel(&state.db, &server_id, &channel_id)
        .await?
        .ok_or_else(|| AppError::not_found("Channel not found"))?;
    if !can_manage(&channel, &user.id, role.as_deref()) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }

    if let Some(name) = &body.name {
        crate::validation::validate_channel_name(name).map_err(AppError::bad_request)?;
    }
    if body.bitrate.is_some() && channel.channel_type != "voice" {
        return Err(AppError::bad_request(
            "Bitrate can only be set on voice channels",
        ));
    }
    let voice_server = match crate::routes::users::nullable_text(&body.voice_server) {
        None => None,
        Some(_) if !role.as_deref().is_some_and(membership::is_admin) => {
            return Err(AppError::forbidden("Only admins choose the voice server"));
        }
        Some(_) if channel.channel_type != "voice" => {
            return Err(AppError::bad_request("Only voice channels have a voice server"));
        }
        Some(choice) => Some(voice_servers::chosen(&state.voice_servers, choice)?),
    };
    let music_server = match crate::routes::users::nullable_text(&body.music_server) {
        None => None,
        Some(_) if !role.as_deref().is_some_and(membership::is_admin) => {
            return Err(AppError::forbidden("Only admins choose the music server"));
        }
        Some(_) if channel.channel_type != "voice" => {
            return Err(AppError::bad_request("Only voice channels have music"));
        }
        Some(choice) => Some(crate::routes::music::chosen_server(&state, choice)?),
    };

    let updated: Channel = sqlx::query_as(
        "UPDATE channels SET name = COALESCE(?, name), bitrate = COALESCE(?, bitrate),
           is_locked = COALESCE(?, is_locked),
           voice_server = CASE WHEN ? THEN ? ELSE voice_server END,
           music_server = CASE WHEN ? THEN ? ELSE music_server END WHERE id = ? RETURNING *",
    )
    .bind(body.name.as_deref().map(str::trim))
    .bind(body.bitrate)
    .bind(body.is_locked)
    .bind(voice_server.is_some())
    .bind(voice_server.flatten())
    .bind(music_server.is_some())
    .bind(music_server.flatten())
    .bind(&channel_id)
    .fetch_one(&state.db)
    .await?;
    // A room's runner changes it freely; an admin changing a room someone else runs is recorded.
    // The voice and music servers are an admin's choice whoever runs the room, so they always are.
    let mut changes = audit::Changes::new();
    if !audit::runs_room(&channel, &user.id) {
        audit::change(&mut changes, "name", &*channel.name, &*updated.name);
        audit::change(&mut changes, "bitrate", channel.bitrate, updated.bitrate);
        audit::change(
            &mut changes,
            "locked",
            channel.is_locked == 1,
            updated.is_locked == 1,
        );
    }
    audit::change(
        &mut changes,
        "voiceServer",
        voice_servers::name_of(&state.voice_servers, channel.voice_server.as_deref()),
        voice_servers::name_of(&state.voice_servers, updated.voice_server.as_deref()),
    );
    audit::change(
        &mut changes,
        "musicServer",
        crate::routes::music::server_name(&state, channel.music_server.as_deref()),
        crate::routes::music::server_name(&state, updated.music_server.as_deref()),
    );
    if !changes.is_empty() {
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::ChannelUpdate,
            Target::channel(&channel),
            Some(changes.into()),
        )
        .await;
    }

    state
        .gateway
        .broadcast_all(&ServerEvent::ChannelUpdate {
            channel_id: updated.id.clone(),
            name: (updated.name != channel.name).then(|| updated.name.clone()),
            bitrate: updated.bitrate,
            voice_server: updated.voice_server.clone(),
            music_server: updated.music_server.clone(),
        })
        .await;
    if updated.music_server != channel.music_server {
        crate::music::remote::choice_changed(&state, std::slice::from_ref(&updated.id)).await;
    }
    // Its call, if there is one, goes to the new choice with everyone in it.
    if updated.voice_server != channel.voice_server {
        voice_servers::follow_choice(&state, &updated).await?;
    }

    if updated.is_locked != channel.is_locked {
        if updated.is_locked == 1 {
            crate::rooms::pass_everyone_inside(&state, &updated.id).await;
        }
        state
            .gateway
            .broadcast_all(&ServerEvent::RoomLockToggled {
                channel_id: updated.id.clone(),
                server_id: updated.server_id.clone(),
                is_locked: updated.is_locked == 1,
            })
            .await;
    }

    Ok(Json(updated))
}

/// DELETE /api/servers/{serverId}/channels/{channelId}
pub async fn delete_channel(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    let role = membership::role(&state.db, &user.id, &server_id).await?;
    let channel = find_channel(&state.db, &server_id, &channel_id)
        .await?
        .ok_or(AppError::Status(StatusCode::NOT_FOUND))?;
    if !can_manage(&channel, &user.id, role.as_deref()) {
        return Err(AppError::Status(StatusCode::FORBIDDEN));
    }
    // A room's runner closes it freely; an admin deleting a room someone else runs is recorded.
    let audited = !audit::runs_room(&channel, &user.id);
    // Only for the record: the deletion goes ahead without it.
    let taken_with = if audited && channel.channel_type == "category" {
        channels_under(&state.db, &channel.id)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("Naming the channels under {}: {e}", channel.id);
                Vec::new()
            })
    } else {
        Vec::new()
    };

    crate::db::delete_channel(&state.db, &channel.id).await?;
    if audited {
        let details = (!taken_with.is_empty()).then(|| json!({ "channels": taken_with }));
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::ChannelDelete,
            Target::channel(&channel),
            details,
        )
        .await;
    }

    if channel.channel_type == "voice" {
        // Occupied voice channels can be deleted: drop their participants and
        // call, including stale entries left behind by WebSocket reconnect races,
        // and LiveKit's rooms for it with everyone still in them.
        state.gateway.clear_voice_channel(&channel_id).await;
        crate::voice_access::channel_deleted(&state.voice_servers, &channel_id);
    }

    state
        .gateway
        .broadcast_all(&ServerEvent::RoomDeleted {
            channel_id,
            server_id,
        })
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// PUT /api/servers/{serverId}/channels/reorder
pub async fn reorder_channels(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<ReorderChannelsRequest>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;

    let channels: Vec<Channel> =
        sqlx::query_as("SELECT * FROM channels WHERE server_id = ? AND type != 'thread'")
            .bind(&server_id)
            .fetch_all(&state.db)
            .await?;
    let by_id: HashMap<&str, &Channel> = channels.iter().map(|c| (c.id.as_str(), c)).collect();

    for item in &body.items {
        let Some(channel) = by_id.get(item.id.as_str()) else {
            return Err(AppError::bad_request(format!(
                "Channel {} not found in server",
                item.id
            )));
        };
        if let Some(parent_id) = &item.parent_id {
            match by_id.get(parent_id.as_str()) {
                Some(parent) if parent.channel_type != "category" => {
                    return Err(AppError::bad_request("Parent must be a category"));
                }
                Some(_) => {}
                None => {
                    return Err(AppError::bad_request(format!(
                        "Parent {parent_id} not found"
                    )))
                }
            }
        }
        let has_children = body
            .items
            .iter()
            .any(|other| other.parent_id.as_deref() == Some(item.id.as_str()));
        if has_children && channel.channel_type != "category" {
            return Err(AppError::bad_request("Only categories can have children"));
        }
    }

    let mut tx = state.db.begin().await?;
    for item in &body.items {
        sqlx::query(
            "UPDATE channels SET parent_id = ?, position = ? WHERE id = ? AND server_id = ?",
        )
        .bind(&item.parent_id)
        .bind(item.position)
        .bind(&item.id)
        .bind(&server_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    // One entry per reorder, if anything moved.
    let moved = body
        .items
        .iter()
        .filter(|item| {
            by_id.get(item.id.as_str()).is_some_and(|channel| {
                channel.parent_id != item.parent_id || channel.position != item.position
            })
        })
        .count();
    if moved > 0 {
        let target = Target {
            kind: "channels",
            id: None,
            name: None,
        };
        let details = json!({ "moved": moved });
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::ChannelReorder,
            target,
            Some(details),
        )
        .await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The text and voice channels under a category, at any depth, by name: what deleting it takes.
async fn channels_under(db: &sqlx::SqlitePool, category_id: &str) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar(
        "WITH RECURSIVE under(id) AS (
            SELECT id FROM channels WHERE parent_id = ?1
            UNION SELECT c.id FROM channels c JOIN under ON c.parent_id = under.id
        )
        SELECT name FROM channels WHERE id IN (SELECT id FROM under) AND type != 'category'
        ORDER BY position, created_at",
    )
    .bind(category_id)
    .fetch_all(db)
    .await
}
