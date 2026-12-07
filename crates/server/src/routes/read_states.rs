use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth::{self, AuthUser};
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

#[derive(Serialize)]
pub struct BadgeResponse {
    badge: i64,
}

/// GET /api/me/badge
///
/// `{badge}`: the caller's count as their app badge shows it (crate::read_states::badge). The
/// phone asks as it leaves the screen and sets its badge to the answer, so this session's phones
/// are taken to show it: a read elsewhere then pushes them only a change (crate::push).
pub async fn badge(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
) -> AppResult<Json<BadgeResponse>> {
    let badge = read_states::badge(&state.db, &user.id, &user.username).await?;
    if let Some(token) = auth::session_token(&headers) {
        sqlx::query(
            r#"UPDATE push_devices SET badge = ?
               WHERE session_id = (SELECT id FROM "session" WHERE token = ?)"#,
        )
        .bind(badge)
        .bind(token)
        .execute(&state.db)
        .await?;
    }
    Ok(Json(BadgeResponse { badge }))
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
