use axum::{extract::State, http::StatusCode, Json};
use livekit_api::access_token::{AccessToken, AccessTokenError, VideoGrants};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTokenRequest {
    channel_id: String,
    /// Viewers join to watch a screen share and cannot publish.
    viewer: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTokenResponse {
    token: String,
    url: String,
    /// Set only in hybrid mode, where screen share uses the self-hosted server.
    screen_token: Option<String>,
    screen_url: Option<String>,
}

struct Participant<'a> {
    identity: &'a str,
    name: &'a str,
    room: &'a str,
    can_publish: bool,
}

fn livekit_token(
    api_key: &str,
    api_secret: &str,
    who: &Participant,
) -> Result<String, AccessTokenError> {
    AccessToken::with_api_key(api_key, api_secret)
        .with_identity(who.identity)
        .with_name(who.name)
        .with_grants(VideoGrants {
            room_join: true,
            room: who.room.to_string(),
            can_publish: who.can_publish,
            can_subscribe: true,
            can_update_own_metadata: true,
            ..Default::default()
        })
        .to_jwt()
}

/// POST /api/voice/token
pub async fn get_token(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<VoiceTokenRequest>,
) -> AppResult<Json<VoiceTokenResponse>> {
    let (server_id, channel_type) =
        sqlx::query_as::<_, (String, String)>("SELECT server_id, type FROM channels WHERE id = ?")
            .bind(&body.channel_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("Channel not found"))?;
    if channel_type != "voice" {
        return Err(AppError::bad_request("Not a voice channel"));
    }
    membership::require_member(&state.db, &user.id, &server_id).await?;

    let config = &state.config;
    let (api_key, api_secret, url) = config.effective_livekit();
    if api_key.is_empty() || api_secret.is_empty() {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "LiveKit not configured. Set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env",
        ));
    }

    let viewer = body.viewer.unwrap_or(false);
    let (identity, name) = if viewer {
        (
            format!("{}-viewer", user.id),
            format!("{} (viewer)", user.username),
        )
    } else {
        (user.id.clone(), user.username.clone())
    };
    let participant = Participant {
        identity: &identity,
        name: &name,
        room: &body.channel_id,
        can_publish: !viewer,
    };

    let token = livekit_token(api_key, api_secret, &participant).map_err(|e| {
        tracing::error!("LiveKit token generation failed: {e}");
        AppError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to generate token",
        )
    })?;

    let screen_token = if config.is_hybrid_livekit() {
        livekit_token(
            &config.livekit_api_key,
            &config.livekit_api_secret,
            &participant,
        )
        .inspect_err(|e| tracing::warn!("LiveKit screen share token generation failed: {e}"))
        .ok()
    } else {
        None
    };

    Ok(Json(VoiceTokenResponse {
        token,
        url: url.to_string(),
        screen_url: screen_token.as_ref().map(|_| config.livekit_url.clone()),
        screen_token,
    }))
}
