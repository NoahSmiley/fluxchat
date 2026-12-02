mod oauth;
mod sessions;
mod token;

pub use oauth::{init_auth, spotify_callback_get};
pub use sessions::{add_to_queue, create_session, delete_session, get_session, remove_from_queue};

use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;
use token::{valid_token, TokenError};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    linked: bool,
    display_name: Option<String>,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
}

/// GET /api/spotify/auth-info
pub async fn get_auth_info(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
) -> AppResult<Json<AccountInfo>> {
    // The account id of a Spotify link is the user's Spotify display name.
    let display_name: Option<String> = sqlx::query_scalar(
        r#"SELECT accountId FROM "account" WHERE userId = ? AND providerId = 'spotify'"#,
    )
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await?;
    Ok(Json(AccountInfo {
        linked: display_name.is_some(),
        display_name,
    }))
}

/// POST /api/spotify/unlink
pub async fn unlink_spotify(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
) -> AppResult<Json<Value>> {
    sqlx::query(r#"DELETE FROM "account" WHERE userId = ? AND providerId = 'spotify'"#)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    Ok(Json(json!({ "success": true })))
}

/// GET /api/spotify/token: an access token for the Web Playback SDK.
pub async fn get_token(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
) -> AppResult<Json<Value>> {
    let token = valid_token(&state, &user.id).await?;
    Ok(Json(json!({ "accessToken": token })))
}

/// GET /api/spotify/search?q=... Searches tracks, or looks up one track when
/// given an open.spotify.com track link. Responds in Spotify's search format.
pub async fn search_tracks(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let no_tracks = || Json(json!({ "tracks": { "items": [] } }));
    let Some(q) = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) else {
        return Ok(no_tracks());
    };

    let token = match valid_token(&state, &user.id).await {
        Ok(token) => token,
        Err(TokenError::Unavailable(reason)) => {
            tracing::error!("Spotify token error for search: {reason}");
            return Err(AppError::unauthorized(format!(
                "Spotify token error: {reason}"
            )));
        }
        Err(e) => return Err(e.into()),
    };

    if let Some(link) = q.split("open.spotify.com/track/").nth(1) {
        let track_id = link.split('?').next().unwrap_or_default();
        if track_id.is_empty() {
            return Ok(no_tracks());
        }
        let response = state
            .http
            .get(format!("https://api.spotify.com/v1/tracks/{track_id}"))
            .bearer_auth(&token)
            .send()
            .await;
        return Ok(match response {
            Ok(r) if r.status().is_success() => {
                let track: Value = r.json().await.unwrap_or_default();
                Json(json!({ "tracks": { "items": [track] } }))
            }
            Ok(r) => {
                tracing::error!("Spotify track lookup failed ({})", r.status());
                no_tracks()
            }
            Err(e) => {
                tracing::error!("Spotify track lookup error: {e}");
                no_tracks()
            }
        });
    }

    let response = state
        .http
        .get("https://api.spotify.com/v1/search")
        .bearer_auth(&token)
        .query(&[("q", q), ("type", "track")])
        .send()
        .await;
    match response {
        Ok(r) if r.status().is_success() => Ok(Json(r.json().await.unwrap_or_default())),
        Ok(r) => {
            let status = r.status();
            let body = r.text().await.unwrap_or_default();
            tracing::error!("Spotify search failed ({status}): {body}");
            Err(AppError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Spotify API error ({status})"),
            ))
        }
        Err(e) => {
            tracing::error!("Spotify search network error: {e}");
            Err(AppError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Search failed",
            ))
        }
    }
}
