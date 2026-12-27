use axum::{extract::State, http::StatusCode, Json};
use livekit_api::access_token::{AccessToken, AccessTokenError, VideoGrants};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Channel;
use crate::voice_servers::{self, Reach};
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTokenRequest {
    channel_id: String,
    /// Viewers (pop-out windows) watch screen shares and cannot publish.
    viewer: Option<bool>,
    /// The desktop app's native stream publisher (docs/STREAMING.md) also needs a token: it
    /// joins the screen room as `<userId>-stream`.
    stream: Option<bool>,
    /// The voice servers this app can connect to, by address (`wss://host`), or `*` for any
    /// (crate::voice_servers). Apps from before there were several don't say.
    voice_hosts: Option<Vec<String>>,
}

/// Two rooms per voice channel, both on the voice server its call is on (crate::voice_servers):
///
/// * the voice room, named after the channel: microphones only. The desktop app's native
///   voice engine, the iOS app and the browser client's voice connection join it;
/// * the screen room (`<channel>:screen`): screen share video and its audio, joined by the
///   web client (in the desktop app that is the webview, which then carries no voice at all).
///
/// Viewers only ever get the screen room, in both pairs.
///
/// A desktop client that asks (`stream: true`) also gets `streamToken`: the native stream
/// publisher's, for `<userId>-stream` in the screen room, which may publish the screen share
/// and its audio and nothing else, and subscribes to nothing. Viewers map `<userId>-stream`
/// back to the member (docs/STREAMING.md, "Rooms and identities").
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTokenResponse {
    token: String,
    url: String,
    screen_token: String,
    screen_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream_token: Option<String>,
    /// With `streamToken`: the home upload the stream may use in all, in kbps, shared by its
    /// copies (`STREAM_UPLOAD_KBPS`; absent: no limit). Docs/STREAMING.md, "Upload".
    #[serde(skip_serializing_if = "Option::is_none")]
    stream_upload_kbps: Option<u32>,
}

/// The native stream publisher's identity in the screen room.
pub fn stream_identity(user_id: &str) -> String {
    format!("{user_id}-stream")
}

/// A screen share pop-out's identity in the screen room: it watches, never publishes.
pub fn viewer_identity(user_id: &str) -> String {
    format!("{user_id}-viewer")
}

/// LiveKit room carrying a channel's screen shares.
pub fn screen_room(channel_id: &str) -> String {
    format!("{channel_id}:screen")
}

struct Participant<'a> {
    identity: &'a str,
    name: &'a str,
    room: &'a str,
    /// Track sources the participant may publish (empty: none).
    sources: &'a [&'a str],
    subscribe: bool,
}

fn livekit_token(
    api_key: &str,
    api_secret: &str,
    ttl: std::time::Duration,
    who: &Participant,
) -> Result<String, AccessTokenError> {
    AccessToken::with_api_key(api_key, api_secret)
        // For connecting, not for the whole call: LiveKit refreshes a connected participant's
        // token itself (crate::voice_access).
        .with_ttl(ttl)
        .with_identity(who.identity)
        .with_name(who.name)
        .with_grants(VideoGrants {
            room_join: true,
            room: who.room.to_string(),
            can_publish: !who.sources.is_empty(),
            can_publish_sources: who.sources.iter().map(|s| s.to_string()).collect(),
            can_subscribe: who.subscribe,
            can_update_own_metadata: true,
            ..Default::default()
        })
        .to_jwt()
}

/// POST /api/voice/token. Every token lasts [`crate::voice_access::TOKEN_TTL`] (ten minutes):
/// ask for a fresh one for every connection, an app's own reconnects included (LiveKit's SDKs
/// reconnect with the tokens LiveKit refreshes during the call). Someone who leaves the call is
/// removed from its rooms.
pub async fn get_token(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<VoiceTokenRequest>,
) -> AppResult<Json<VoiceTokenResponse>> {
    let channel: Channel = sqlx::query_as("SELECT * FROM channels WHERE id = ?")
        .bind(&body.channel_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("Channel not found"))?;
    if channel.channel_type != "voice" {
        return Err(AppError::bad_request("Not a voice channel"));
    }
    membership::require_member(&state.db, &user.id, &channel.server_id).await?;
    if !crate::rooms::may_enter(&state, &channel, &user.id).await? {
        return Err(AppError::forbidden("This room is locked. Knock to get in."));
    }

    let server = voice_servers::place(&state, &channel, &Reach::of(body.voice_hosts)).await?;
    if server.api_key.is_empty() || server.api_secret.is_empty() {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "LiveKit not configured. Set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env",
        ));
    }
    let sign = |who: &Participant| {
        let ttl = state.voice_access.timing().token_ttl;
        livekit_token(
            &server.api_key,
            &server.api_secret,
            ttl,
            who,
        )
        .map_err(|e| {
            tracing::error!("LiveKit token generation failed: {e}");
            AppError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to generate token",
            )
        })
    };

    let screen_room = screen_room(&body.channel_id);
    // On the way in: entitled to the rooms while the token lasts, before the gateway hears the join.
    // A removal for an earlier leave that is under way finishes first, so it can't take out the
    // session this token opens (crate::voice_access::left_call).
    state.voice_access.issue(&body.channel_id, &user.id).await;
    if body.viewer.unwrap_or(false) {
        let identity = viewer_identity(&user.id);
        let name = format!("{} (viewer)", user.username);
        let token = sign(&Participant {
            identity: &identity,
            name: &name,
            room: &screen_room,
            sources: &[],
            subscribe: true,
        })?;
        return Ok(Json(VoiceTokenResponse {
            screen_token: token.clone(),
            screen_url: server.url.clone(),
            token,
            url: server.url.clone(),
            stream_token: None,
            stream_upload_kbps: None,
        }));
    }

    // A member a moderator muted may not publish, and one deafened may not listen either
    // (crate::voice_moderation): the SFU holds them to it whatever their app does.
    let moderation = crate::voice_moderation::of(&state.db, &user.id, &channel.server_id).await?;
    let token = sign(&Participant {
        identity: &user.id,
        name: &user.username,
        room: &body.channel_id,
        sources: if moderation.may_speak() { &["microphone"] } else { &[] },
        subscribe: moderation.may_listen(),
    })?;
    let screen_token = sign(&Participant {
        identity: &user.id,
        name: &user.username,
        room: &screen_room,
        sources: &["screen_share", "screen_share_audio"],
        subscribe: true,
    })?;
    let stream_token = if body.stream.unwrap_or(false) {
        Some(sign(&Participant {
            identity: &stream_identity(&user.id),
            name: &user.username,
            room: &screen_room,
            sources: &["screen_share", "screen_share_audio"],
            subscribe: false,
        })?)
    } else {
        None
    };
    let stream_upload_kbps = stream_token
        .as_ref()
        .and(Some(server.stream_upload_kbps))
        .filter(|&kbps| kbps > 0);
    Ok(Json(VoiceTokenResponse {
        token,
        url: server.url.clone(),
        screen_token,
        screen_url: server.url.clone(),
        stream_token,
        stream_upload_kbps,
    }))
}

/// A voice server as the apps list it, for admins to choose from.
#[derive(Serialize)]
pub struct VoiceServerView {
    id: String,
    name: String,
    /// It answered this server within the last few seconds.
    up: bool,
}

/// GET /api/voice/servers: the voice servers, the first the one used when nobody chose.
pub async fn list_voice_servers(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
) -> Json<Vec<VoiceServerView>> {
    let servers = &state.voice_servers;
    let views = servers.all().iter().map(|server| async move {
        VoiceServerView {
            id: server.id.clone(),
            name: server.name.clone(),
            up: servers.answers(server).await,
        }
    });
    Json(futures::future::join_all(views).await)
}
