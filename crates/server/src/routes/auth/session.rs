use axum::{
    extract::State,
    http::{header::SET_COOKIE, HeaderMap},
    response::IntoResponse,
    Json,
};
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;

use crate::auth;
use crate::error::AppResult;
use crate::AppState;

/// POST /api/auth/sign-out
pub async fn sign_out(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<impl IntoResponse> {
    if let Some(token) = auth::session_token(&headers) {
        sqlx::query(r#"DELETE FROM "session" WHERE token = ?"#)
            .bind(token)
            .execute(&state.db)
            .await?;
    }
    Ok(([(SET_COOKIE, auth::expired_session_cookie())], Json(json!({}))))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SessionUser {
    id: String,
    email: String,
    username: String,
    image: Option<String>,
    ring_style: String,
    ring_spin: bool,
    status: String,
    intro_sound_url: Option<String>,
    exit_sound_url: Option<String>,
    #[serde(skip)]
    expires_at: String,
}

/// GET /api/auth/get-session. Responds `null` rather than 401 when there is no
/// valid session; clients use it to probe whether they are signed in.
pub async fn get_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Option<serde_json::Value>>> {
    let Some(token) = auth::session_token(&headers).filter(|t| !t.is_empty()) else {
        return Ok(Json(None));
    };

    let user = sqlx::query_as::<_, SessionUser>(
        r#"SELECT u.id, u.email, u.username, u.image, u.ring_style, u.ring_spin, u.status,
                  '/files/' || intro_sound.id || '/' || intro_sound.filename AS intro_sound_url,
                  '/files/' || exit_sound.id || '/' || exit_sound.filename AS exit_sound_url,
                  s.expiresAt AS expires_at
           FROM "session" s
           JOIN "user" u ON u.id = s.userId
           LEFT JOIN attachments intro_sound ON intro_sound.id = u.intro_sound_attachment_id
           LEFT JOIN attachments exit_sound ON exit_sound.id = u.exit_sound_attachment_id
           WHERE s.token = ?"#,
    )
    .bind(token)
    .fetch_optional(&state.db)
    .await?
    .filter(|user| !auth::is_expired(&user.expires_at));

    Ok(Json(user.map(|user| json!({ "user": user }))))
}
