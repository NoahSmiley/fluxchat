use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::read_states::{self, AckRefused, ReadState};
use crate::AppState;

/// GET /api/me/read-states
///
/// Every text channel and DM the caller can read: `{channelId, lastReadAt, lastReadMessageId,
/// unread, mentions}` (crate::read_states).
pub async fn list(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<ReadState>>> {
    Ok(Json(
        read_states::list(&state.db, &user.id, &user.username).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckRequest {
    message_id: String,
}

/// POST /api/channels/{channelId}/ack
///
/// The gateway's `ack` for a client without a socket: 204 whether or not the read point moved
/// (it never moves back), and `read_state` to the caller's connections if it did. The channel is
/// a text channel or a DM; 404 for an unknown one or a message not in it, 403 for one the caller
/// can't read.
pub async fn ack(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    body: Result<Json<AckRequest>, JsonRejection>,
) -> AppResult<StatusCode> {
    let Json(body) = body.map_err(|e| AppError::bad_request(e.body_text()))?;
    match read_states::ack_and_announce(&state, &user.id, &channel_id, &body.message_id).await {
        Ok(_) => Ok(StatusCode::NO_CONTENT),
        Err(AckRefused::UnknownChannel) => Err(AppError::not_found("Channel not found")),
        Err(AckRefused::Forbidden) => Err(AppError::forbidden("Not your channel")),
        Err(AckRefused::UnknownMessage) => Err(AppError::not_found("Message not found")),
        Err(AckRefused::Db(e)) => Err(e.into()),
    }
}
