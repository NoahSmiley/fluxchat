use serde::Deserialize;

use crate::error::AppError;
use crate::AppState;

pub const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";

/// Tokens are refreshed this long before they expire, so callers never get one
/// that dies mid-request.
const REFRESH_MARGIN: chrono::Duration = chrono::Duration::minutes(5);

#[derive(Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: i64,
    #[serde(default)]
    pub scope: String,
}

/// Why no Spotify access token is available.
#[derive(Debug)]
pub enum TokenError {
    /// The account is not linked or cannot be refreshed. The message is shown to the user.
    Unavailable(String),
    Database(sqlx::Error),
}

impl From<sqlx::Error> for TokenError {
    fn from(err: sqlx::Error) -> Self {
        Self::Database(err)
    }
}

impl From<TokenError> for AppError {
    fn from(err: TokenError) -> Self {
        match err {
            TokenError::Unavailable(reason) => AppError::unauthorized(reason),
            TokenError::Database(e) => e.into(),
        }
    }
}

fn unavailable(reason: impl Into<String>) -> TokenError {
    TokenError::Unavailable(reason.into())
}

/// The user's Spotify access token, refreshed first if it is about to expire.
pub async fn valid_token(state: &AppState, user_id: &str) -> Result<String, TokenError> {
    let (access_token, expires_at, refresh_token) =
        sqlx::query_as::<_, (Option<String>, Option<String>, Option<String>)>(
            r#"SELECT accessToken, accessTokenExpiresAt, refreshToken FROM "account"
               WHERE userId = ? AND providerId = 'spotify'"#,
        )
        .bind(user_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| unavailable("Spotify not linked"))?;

    let fresh = expires_at
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(&at).ok())
        .is_some_and(|at| chrono::Utc::now() <= at - REFRESH_MARGIN);
    match access_token {
        Some(token) if fresh => Ok(token),
        _ => {
            let refresh_token = refresh_token.ok_or_else(|| unavailable("No refresh token"))?;
            refresh(state, user_id, &refresh_token).await
        }
    }
}

async fn refresh(
    state: &AppState,
    user_id: &str,
    refresh_token: &str,
) -> Result<String, TokenError> {
    let client_id = state
        .config
        .spotify_client_id
        .as_deref()
        .ok_or_else(|| unavailable("No SPOTIFY_CLIENT_ID"))?;

    let response = state
        .http
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", client_id),
        ])
        .send()
        .await
        .map_err(|e| unavailable(format!("Network error: {e}")))?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        tracing::error!("Spotify token refresh failed ({status}): {body}");
        return Err(unavailable(format!("Token refresh failed ({status})")));
    }
    let token: TokenResponse = response
        .json()
        .await
        .map_err(|_| unavailable("Parse error"))?;

    let now = chrono::Utc::now();
    sqlx::query(
        r#"UPDATE "account" SET
             accessToken = ?,
             refreshToken = COALESCE(?, refreshToken),
             accessTokenExpiresAt = ?,
             updatedAt = ?
           WHERE userId = ? AND providerId = 'spotify'"#,
    )
    .bind(&token.access_token)
    .bind(&token.refresh_token)
    .bind((now + chrono::Duration::seconds(token.expires_in)).to_rfc3339())
    .bind(now.to_rfc3339())
    .bind(user_id)
    .execute(&state.db)
    .await?;
    Ok(token.access_token)
}
