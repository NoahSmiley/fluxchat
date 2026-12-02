//! Session authentication for REST requests and the gateway.

use axum::{
    extract::FromRequestParts,
    http::{
        header::{AUTHORIZATION, COOKIE},
        request::Parts,
        HeaderMap, HeaderValue,
    },
};
use sqlx::SqlitePool;
use std::sync::Arc;

use crate::error::{AppError, AppResult};
use crate::AppState;

/// The cookie name is inherited from Better Auth, which issued the first sessions.
const SESSION_COOKIE: &str = "better-auth.session_token";
const SESSION_TTL: chrono::Duration = chrono::Duration::days(30);

/// The authenticated user making a request.
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: String,
    pub username: String,
}

/// The session token from an `Authorization: Bearer` header, else from the session cookie.
pub fn session_token(headers: &HeaderMap) -> Option<&str> {
    let bearer = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    bearer.or_else(|| {
        headers
            .get(COOKIE)?
            .to_str()
            .ok()?
            .split(';')
            .find_map(|c| c.trim().strip_prefix(SESSION_COOKIE)?.strip_prefix('='))
    })
}

/// Resolves a session token to its user. Unknown and expired sessions are 401s.
pub async fn authenticate(db: &SqlitePool, token: &str) -> AppResult<AuthUser> {
    let (id, username, expires_at) = sqlx::query_as::<_, (String, String, String)>(
        r#"SELECT u.id, u.username, s.expiresAt
           FROM "session" s
           JOIN "user" u ON u.id = s.userId
           WHERE s.token = ?"#,
    )
    .bind(token)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::unauthorized("Invalid session"))?;

    if is_expired(&expires_at) {
        return Err(AppError::unauthorized("Session expired"));
    }
    Ok(AuthUser { id, username })
}

/// Session expiry timestamps are RFC 3339 strings in UTC, which order correctly as text.
pub fn is_expired(expires_at: &str) -> bool {
    expires_at < chrono::Utc::now().to_rfc3339().as_str()
}

/// Starts a session for `user_id` and returns its token.
pub async fn create_session(db: &SqlitePool, user_id: &str) -> sqlx::Result<String> {
    let token = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    sqlx::query(
        r#"INSERT INTO "session" (id, userId, token, expiresAt, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?)"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(&token)
    .bind((now + SESSION_TTL).to_rfc3339())
    .bind(now.to_rfc3339())
    .bind(now.to_rfc3339())
    .execute(db)
    .await?;
    Ok(token)
}

/// `Set-Cookie` value that stores `token` for the lifetime of the session.
pub fn session_cookie(token: &str) -> AppResult<HeaderValue> {
    let cookie = format!(
        "{SESSION_COOKIE}={token}; HttpOnly; SameSite=None; Path=/; Max-Age={}",
        SESSION_TTL.num_seconds()
    );
    Ok(HeaderValue::try_from(cookie)?)
}

/// `Set-Cookie` value that deletes the session cookie.
pub fn expired_session_cookie() -> HeaderValue {
    HeaderValue::from_static(
        "better-auth.session_token=; HttpOnly; SameSite=None; Path=/; Max-Age=0",
    )
}

impl FromRequestParts<Arc<AppState>> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, AppError> {
        let token = session_token(&parts.headers)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| AppError::unauthorized("Not authenticated"))?;
        authenticate(&state.db, token).await
    }
}
