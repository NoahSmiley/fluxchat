use axum::{
    extract::{rejection::JsonRejection, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Serialize;
use std::sync::Arc;

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::notification_settings::{self, NotificationSettings};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Serialize)]
pub struct SettingsResponse {
    settings: NotificationSettings,
    /// Whether the person ever saved any; the defaults otherwise.
    stored: bool,
}

/// GET /api/me/notification-settings
pub async fn get(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<SettingsResponse>> {
    let (settings, stored) = notification_settings::load(&state.db, &user.id).await?;
    Ok(Json(SettingsResponse { settings, stored }))
}

/// PUT /api/me/notification-settings with the whole document
///
/// 400 for unknown levels, ids over 64 characters, maps over 500 entries or a mute that is
/// neither a time nor -1. Then 204, and `notification_settings {settings}` to the person's
/// connections on their other sessions (other devices): the one that saved knows. Mention mutes
/// change what the badge counts, so their phones get it again if it changed (crate::push).
pub async fn put(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    body: Result<Json<NotificationSettings>, JsonRejection>,
) -> AppResult<StatusCode> {
    let Json(settings) = body.map_err(|e| AppError::bad_request(e.body_text()))?;
    settings.validate().map_err(AppError::bad_request)?;
    notification_settings::save(&state.db, &user.id, &settings).await?;
    let session = auth::session_token(&headers).unwrap_or_default();
    state
        .gateway
        .send_to_user_elsewhere(
            &user.id,
            session,
            &ServerEvent::NotificationSettings { settings },
        )
        .await;
    crate::push::Push::badge_changed(&state, &user.id, None);
    Ok(StatusCode::NO_CONTENT)
}
