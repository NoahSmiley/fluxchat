use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

use super::channels::{can_manage, find_channel};
use crate::audit::{self, Action, Target};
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
        .grant_room_pass(&channel_id, &body.user_id)
        .await;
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
///
/// Anyone may invite to an unlocked room. A locked room takes invites only
/// from people who may already enter it, and the invite lets its guest in.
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

    let room = find_channel(&state.db, &server_id, &channel_id)
        .await?
        .filter(|c| c.is_room == 1)
        .ok_or_else(|| AppError::not_found("Room not found"))?;
    if room.is_locked == 1 {
        if !crate::rooms::may_enter(&state, &room, &user.id).await? {
            return Err(AppError::forbidden(
                "This room is locked. Only people who can get in may invite.",
            ));
        }
        state.gateway.grant_room_pass(&room.id, &body.user_id).await;
    }
    let room_name = room.name;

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
/// Takes a user out of this voice channel's call and tells their client to
/// join another one. The removal doesn't wait for their client: a moved user
/// stops hearing this call (its end-to-end encryption group drops them) even
/// if their app never moves.
pub async fn move_user(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, channel_id)): Path<(String, String)>,
    Json(body): Json<MoveUserRequest>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;

    let source = find_channel(&state.db, &server_id, &channel_id)
        .await?
        .ok_or_else(|| AppError::not_found("Source channel not found"))?;
    let target = find_channel(&state.db, &server_id, &body.target_channel_id)
        .await?
        .ok_or_else(|| AppError::not_found("Target channel not found"))?;

    let Some(moved) = state
        .gateway
        .voice_channel_participants(&channel_id)
        .await
        .into_iter()
        .find(|p| p.user_id == body.user_id)
    else {
        return Err(AppError::bad_request("User is not in the source channel"));
    };
    state
        .gateway
        .grant_room_pass(&target.id, &body.user_id)
        .await;
    if target.id != channel_id {
        crate::ws::handler::remove_from_voice(&state, &channel_id, &body.user_id).await;
        let rooms = json!({ "fromId": source.id, "from": source.name, "toId": target.id, "to": target.name });
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::MemberMove,
            Target::new("member", &body.user_id, &moved.username),
            Some(rooms),
        )
        .await;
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
