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
use crate::models::{SOUND_URL_COLUMNS, SOUND_URL_JOINS};
use crate::profile_images;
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
    Ok((
        [(SET_COOKIE, auth::expired_session_cookie())],
        Json(json!({})),
    ))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CurrentUser {
    id: String,
    email: String,
    username: String,
    image: Option<String>,
    /// The profile header.
    banner_css: Option<String>,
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

    let user = sqlx::query_as::<_, CurrentUser>(&format!(
        r#"SELECT u.id, u.email, u.username, u.image, u.banner_css, u.status,
                  {SOUND_URL_COLUMNS}, s.expiresAt AS expires_at
           FROM "session" s
           JOIN "user" u ON u.id = s.userId
           {SOUND_URL_JOINS}
           WHERE s.token = ?"#
    ))
    .bind(token)
    .fetch_optional(&state.db)
    .await?
    .filter(|user| !auth::is_expired(&user.expires_at))
    .map(|user| CurrentUser {
        image: profile_images::public(&state.config.public_url, user.image),
        banner_css: profile_images::public(&state.config.public_url, user.banner_css),
        ..user
    });

    Ok(Json(user.map(|user| json!({ "user": user }))))
}
