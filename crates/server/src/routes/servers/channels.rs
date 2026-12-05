use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Channel;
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

pub(super) async fn find_channel(
    db: &sqlx::SqlitePool,
    server_id: &str,
    channel_id: &str,
) -> sqlx::Result<Option<Channel>> {
    sqlx::query_as("SELECT * FROM channels WHERE id = ? AND server_id = ?")
        .bind(channel_id)
        .bind(server_id)
        .fetch_optional(db)
        .await
}

/// GET /api/servers/{serverId}/channels
pub async fn list_channels(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<Channel>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let channels = sqlx::query_as(
        "SELECT * FROM channels WHERE server_id = ? ORDER BY position ASC, created_at ASC",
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
    if body.is_room {
        if role.is_none() {
            return Err(AppError::forbidden("Not a member of this server"));
        }
    } else if !role.as_deref().is_some_and(membership::is_admin) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }

    let channel_type = if body.is_room {
        "voice"
    } else {
        body.channel_type.as_str()
    };
    if !CHANNEL_TYPES.contains(&channel_type) {
        return Err(AppError::bad_request("Invalid channel type"));
    }

    if body.is_room {
        crate::rooms::check_can_open(&state, &server_id, &user.id).await?;
    }

    let name = body.name.trim();
    if body.is_room {
        if name.is_empty() || name.len() > MAX_ROOM_NAME_LENGTH {
            return Err(AppError::bad_request("Room name must be 1-64 characters"));
        }
    } else {
        flux_shared::validation::validate_channel_name(&body.name)
            .map_err(AppError::bad_request)?;
    }

    let parent_id = if body.is_room {
        None
    } else {
        body.parent_id.clone()
    };
    if let Some(parent_id) = &parent_id {
        let parent = find_channel(&state.db, &server_id, parent_id)
            .await?
            .ok_or_else(|| AppError::bad_request("Parent channel not found"))?;
        if parent.channel_type != "category" {
            return Err(AppError::bad_request("Parent must be a category"));
        }
        if body.channel_type == "category" {
            check_category_depth(&state.db, parent_id).await?;
        }
    }

    let max_position: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(position) FROM channels WHERE server_id = ? AND parent_id IS ?",
    )
    .bind(&server_id)
    .bind(&parent_id)
    .fetch_one(&state.db)
    .await?;

    let channel = Channel {
        id: uuid::Uuid::new_v4().to_string(),
        server_id,
        name: name.to_string(),
        channel_type: channel_type.to_string(),
        bitrate: if channel_type == "voice" {
            body.bitrate
        } else {
            None
        },
        parent_id,
        position: max_position.map_or(0, |p| p + 1),
        is_room: i64::from(body.is_room),
        creator_id: body.is_room.then(|| user.id.clone()),
        is_locked: 0,
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, bitrate, parent_id, position, is_room, creator_id, is_locked, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&channel.id)
    .bind(&channel.server_id)
    .bind(&channel.name)
    .bind(&channel.channel_type)
    .bind(channel.bitrate)
    .bind(&channel.parent_id)
    .bind(channel.position)
    .bind(channel.is_room)
    .bind(&channel.creator_id)
    .bind(channel.is_locked)
    .bind(&channel.created_at)
    .execute(&state.db)
    .await?;

    state
        .gateway
        .broadcast_all(
            &ServerEvent::RoomCreated {
                channel: channel.clone(),
            },
            None,
        )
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
        flux_shared::validation::validate_channel_name(name).map_err(AppError::bad_request)?;
    }
    if body.bitrate.is_some() && channel.channel_type != "voice" {
        return Err(AppError::bad_request(
            "Bitrate can only be set on voice channels",
        ));
    }

    let updated = Channel {
        name: body
            .name
            .as_deref()
            .map_or(&*channel.name, str::trim)
            .to_string(),
        bitrate: body.bitrate.or(channel.bitrate),
        is_locked: body.is_locked.map_or(channel.is_locked, i64::from),
        ..channel.clone()
    };

    sqlx::query("UPDATE channels SET name = ?, bitrate = ?, is_locked = ? WHERE id = ?")
        .bind(&updated.name)
        .bind(updated.bitrate)
        .bind(updated.is_locked)
        .bind(&channel_id)
        .execute(&state.db)
        .await?;

    state
        .gateway
        .broadcast_all(
            &ServerEvent::ChannelUpdate {
                channel_id: updated.id.clone(),
                name: (updated.name != channel.name).then(|| updated.name.clone()),
                bitrate: updated.bitrate,
            },
            None,
        )
        .await;

    if updated.is_locked != channel.is_locked {
        if updated.is_locked == 1 {
            crate::rooms::pass_everyone_inside(&state, &updated.id).await;
        }
        state
            .gateway
            .broadcast_all(
                &ServerEvent::RoomLockToggled {
                    channel_id: updated.id.clone(),
                    server_id: updated.server_id.clone(),
                    is_locked: updated.is_locked == 1,
                },
                None,
            )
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

    sqlx::query("DELETE FROM channels WHERE id = ? AND server_id = ?")
        .bind(&channel_id)
        .bind(&server_id)
        .execute(&state.db)
        .await?;

    if channel.channel_type == "voice" {
        // Occupied voice channels can be deleted: drop their participants and
        // call, including stale entries left behind by WebSocket reconnect races.
        state.gateway.clear_voice_channel(&channel_id).await;
    }

    state
        .gateway
        .broadcast_all(
            &ServerEvent::RoomDeleted {
                channel_id,
                server_id,
            },
            None,
        )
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

    let channels: Vec<Channel> = sqlx::query_as("SELECT * FROM channels WHERE server_id = ?")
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
    Ok(StatusCode::NO_CONTENT)
}
