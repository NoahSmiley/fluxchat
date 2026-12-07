use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::AppState;

#[derive(Deserialize)]
pub struct DeviceRequest {
    /// The APNs environment the app was built for: `sandbox` or `production`.
    environment: String,
}

/// An APNs device token as the app sends it, 64 to 200 hex digits, kept in lowercase.
fn device_token(token: &str) -> AppResult<String> {
    if (64..=200).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(token.to_ascii_lowercase())
    } else {
        Err(AppError::bad_request(
            "A device token is 64 to 200 hex digits",
        ))
    }
}

/// PUT /api/push/devices/{token} {environment}
///
/// Registers the phone for push on this session: 204. A token seen before, under another session
/// or person, moves here. Signing out, or the session ending, takes the device with it.
pub async fn put_device(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Path(token): Path<String>,
    body: Result<Json<DeviceRequest>, JsonRejection>,
) -> AppResult<StatusCode> {
    let token = device_token(&token)?;
    let Json(body) = body.map_err(|e| AppError::bad_request(e.body_text()))?;
    if !matches!(body.environment.as_str(), "sandbox" | "production") {
        return Err(AppError::bad_request(
            "The environment is sandbox or production",
        ));
    }
    let session: String = sqlx::query_scalar(r#"SELECT id FROM "session" WHERE token = ?"#)
        .bind(auth::session_token(&headers).unwrap_or_default())
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::unauthorized("Not authenticated"))?;
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO push_devices (token, user_id, session_id, environment, created_at, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT (token) DO UPDATE SET
             user_id = excluded.user_id,
             session_id = excluded.session_id,
             environment = excluded.environment,
             last_seen_at = excluded.last_seen_at",
    )
    .bind(&token)
    .bind(&user.id)
    .bind(&session)
    .bind(&body.environment)
    .bind(&now)
    .execute(&state.db)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/push/devices/{token}
///
/// 204; removes the device only if it is the caller's.
pub async fn delete_device(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(token): Path<String>,
) -> AppResult<StatusCode> {
    let token = device_token(&token)?;
    sqlx::query("DELETE FROM push_devices WHERE token = ? AND user_id = ?")
        .bind(&token)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
