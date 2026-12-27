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
/// A session in use is extended to [`SESSION_TTL`] from now once it has less than this left: a
/// session used every day is written at most once a day, and one in use never ends.
const RENEW_UNDER: chrono::Duration = chrono::Duration::days(29);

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

/// Resolves a session token to its user. Unknown and expired sessions are 401s. A session in use
/// slides: once it has less than 29 days left it is extended to 30 days from now.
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
    renew_if_due(db, token, &expires_at).await;
    Ok(AuthUser { id, username })
}

/// Extends a session that has less than [`RENEW_UNDER`] left to [`SESSION_TTL`] from now. A
/// failed write only leaves the session as it was, so it doesn't fail the request.
async fn renew_if_due(db: &SqlitePool, token: &str, expires_at: &str) {
    let now = chrono::Utc::now();
    let due_before = (now + RENEW_UNDER).to_rfc3339();
    if expires_at >= due_before.as_str() {
        return;
    }
    // Only while still due: requests racing each other write once.
    let renewed = sqlx::query(
        r#"UPDATE "session" SET expiresAt = ?, updatedAt = ? WHERE token = ? AND expiresAt < ?"#,
    )
    .bind((now + SESSION_TTL).to_rfc3339())
    .bind(now.to_rfc3339())
    .bind(token)
    .bind(&due_before)
    .execute(db)
    .await;
    if let Err(e) = renewed {
        tracing::warn!("Extending a session: {e}");
    }
}

/// Deletes sessions that have ended, with what is bound to them (a phone's push device). They
/// are refused anyway. Returns how many went.
pub async fn prune_expired_sessions(db: &SqlitePool) -> sqlx::Result<u64> {
    let pruned = sqlx::query(r#"DELETE FROM "session" WHERE expiresAt < ?"#)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(db)
        .await?;
    Ok(pruned.rows_affected())
}

/// Session expiry timestamps are RFC 3339 strings in UTC, which order correctly as text.
pub fn is_expired(expires_at: &str) -> bool {
    expires_at < chrono::Utc::now().to_rfc3339().as_str()
}

/// Starts a session for `user_id` and returns its token.
pub async fn create_session(db: impl sqlx::SqliteExecutor<'_>, user_id: &str) -> sqlx::Result<String> {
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
