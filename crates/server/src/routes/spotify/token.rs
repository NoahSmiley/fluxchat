use serde::Deserialize;

use crate::error::{AppError, AppResult};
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

/// The user's Spotify access token, refreshed first if it is about to expire. Without one (not
/// linked, or it can't be refreshed) a 401 says why, for the user to see.
pub async fn valid_token(state: &AppState, user_id: &str) -> AppResult<String> {
    let (access_token, expires_at, refresh_token) =
        sqlx::query_as::<_, (Option<String>, Option<String>, Option<String>)>(
            r#"SELECT accessToken, accessTokenExpiresAt, refreshToken FROM "account"
               WHERE userId = ? AND providerId = 'spotify'"#,
        )
        .bind(user_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::unauthorized("Spotify not linked"))?;

    let fresh = expires_at
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(&at).ok())
        .is_some_and(|at| chrono::Utc::now() <= at - REFRESH_MARGIN);
    match access_token {
        Some(token) if fresh => Ok(token),
        _ => {
            let refresh_token =
                refresh_token.ok_or_else(|| AppError::unauthorized("No refresh token"))?;
            refresh(state, user_id, &refresh_token).await
        }
    }
}

async fn refresh(state: &AppState, user_id: &str, refresh_token: &str) -> AppResult<String> {
    let client_id = state
        .config
        .spotify_client_id
        .as_deref()
        .ok_or_else(|| AppError::unauthorized("No SPOTIFY_CLIENT_ID"))?;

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
        .map_err(|e| AppError::unauthorized(format!("Network error: {e}")))?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        tracing::error!("Spotify token refresh failed ({status}): {body}");
        return Err(AppError::unauthorized(format!(
            "Token refresh failed ({status})"
        )));
    }
    let token: TokenResponse = response
        .json()
        .await
        .map_err(|_| AppError::unauthorized("Parse error"))?;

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
