use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

use super::channels::{can_manage, find_channel};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetUser {
    user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveUserRequest {
    user_id: String,
    target_channel_id: String,
}

/// POST /api/servers/{serverId}/rooms/{channelId}/accept-knock
pub async fn accept_knock(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
    Json(body): Json<TargetUser>,
) -> AppResult<StatusCode> {
    let role = membership::role(&state.db, &user.id, &server_id).await?;
    let room = find_channel(&state.db, &server_id, &channel_id)
        .await?
        .ok_or(AppError::Status(StatusCode::NOT_FOUND))?;
    if !can_manage(&room, &user.id, role.as_deref()) {
        return Err(AppError::Status(StatusCode::FORBIDDEN));
    }

    state
        .gateway
        .send_to_user(
            &body.user_id,
            &ServerEvent::RoomKnockAccepted { channel_id },
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// POST /api/servers/{serverId}/rooms/{channelId}/invite
pub async fn invite_to_room(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
    Json(body): Json<TargetUser>,
) -> AppResult<StatusCode> {
    if membership::role(&state.db, &user.id, &server_id)
        .await?
        .is_none()
    {
        return Err(AppError::forbidden("Not a member"));
    }

    let room_name: String = sqlx::query_scalar(
        "SELECT name FROM channels WHERE id = ? AND server_id = ? AND is_room = 1",
    )
    .bind(&channel_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Room not found"))?;

    if membership::role(&state.db, &body.user_id, &server_id)
        .await?
        .is_none()
    {
        return Err(AppError::bad_request("Target user is not a server member"));
    }

    state
        .gateway
        .send_to_user(
            &body.user_id,
            &ServerEvent::RoomInvite {
                channel_id,
                channel_name: room_name,
                inviter_id: user.id,
                inviter_username: user.username,
                server_id,
            },
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// POST /api/servers/{serverId}/rooms/{channelId}/move
///
/// Tells a user in this voice channel to move to another one; their client
/// performs the move.
pub async fn move_user(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
    Json(body): Json<MoveUserRequest>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;

    if find_channel(&state.db, &server_id, &channel_id)
        .await?
        .is_none()
    {
        return Err(AppError::not_found("Source channel not found"));
    }
    let target = find_channel(&state.db, &server_id, &body.target_channel_id)
        .await?
        .ok_or_else(|| AppError::not_found("Target channel not found"))?;

    let in_channel = state
        .gateway
        .voice_channel_participants(&channel_id)
        .await
        .iter()
        .any(|p| p.user_id == body.user_id);
    if !in_channel {
        return Err(AppError::bad_request("User is not in the source channel"));
    }

    state
        .gateway
        .send_to_user(
            &body.user_id,
            &ServerEvent::RoomForceMove {
                target_channel_id: target.id,
                target_channel_name: target.name,
            },
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}
