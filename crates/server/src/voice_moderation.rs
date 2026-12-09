//! Server mute and server deafen: an owner or admin silences a member in the server's voice
//! channels (nobody hears them), or deafens them (they hear nobody, and are muted too), until one
//! lifts it. Kept in `memberships` (`voice_muted`, `voice_deafened`), so it survives leaving and
//! rejoining, reconnecting and restarting.
//!
//! The server enforces it, not the member's client: the voice room token says what they may do
//! (`can_publish` off while muted or deafened, `can_subscribe` off while deafened), and for
//! someone already in a call LiveKit is told the same (`UpdateParticipant`), which takes their
//! microphone down and stops what they hear at the SFU at once. Everyone sees it in the call's
//! occupants (`VoiceParticipant::server_muted`, `server_deafened`); the member's own app also
//! learns it from LiveKit and says so.

use livekit_api::services::room::{RoomClient, UpdateParticipantOptions};
use livekit_api::services::{ServiceError, TwirpError, TwirpErrorCode};
use livekit_protocol::{ParticipantPermission, TrackSource};
use sqlx::SqlitePool;

use crate::config::Config;

/// A member's server mute and deafen.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Moderation {
    pub muted: bool,
    pub deafened: bool,
}

impl Moderation {
    /// May publish their microphone: neither muted nor deafened.
    pub fn may_speak(self) -> bool {
        !self.muted && !self.deafened
    }

    /// May hear the call.
    pub fn may_listen(self) -> bool {
        !self.deafened
    }
}

/// The member's server mute and deafen; nothing for someone who isn't a member.
pub async fn of(db: &SqlitePool, user_id: &str, server_id: &str) -> sqlx::Result<Moderation> {
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT voice_muted, voice_deafened FROM memberships WHERE user_id = ? AND server_id = ?",
    )
    .bind(user_id)
    .bind(server_id)
    .fetch_optional(db)
    .await?;
    Ok(row.map_or_else(Moderation::default, |(muted, deafened)| Moderation { muted, deafened }))
}

/// The voice room permissions for `moderation`: what the token grants a member (microphone only,
/// data, their own metadata for deafen), less what a moderator took away. LiveKit replaces the
/// whole permission, so all of it is sent.
pub fn permission(moderation: Moderation) -> ParticipantPermission {
    ParticipantPermission {
        can_subscribe: moderation.may_listen(),
        can_publish: moderation.may_speak(),
        can_publish_data: true,
        can_publish_sources: vec![TrackSource::Microphone as i32],
        can_update_metadata: true,
        ..Default::default()
    }
}

/// LIVEKIT_URL (what clients connect to) as the HTTP address of its API.
fn http_url(livekit_url: &str) -> String {
    let url = livekit_url.trim_end_matches('/');
    if let Some(rest) = url.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = url.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        url.to_string()
    }
}

/// Tells LiveKit what `identity` may do in `room` now. Someone LiveKit doesn't have in the room
/// (their app hasn't connected, or has left) gets it with their next token instead.
pub async fn tell_livekit(
    config: &Config,
    room: &str,
    identity: &str,
    moderation: Moderation,
) -> Result<(), String> {
    if config.livekit_api_key.is_empty() || config.livekit_api_secret.is_empty() {
        return Err("LiveKit isn't configured".into());
    }
    let client = RoomClient::with_api_key(
        &http_url(&config.livekit_url),
        &config.livekit_api_key,
        &config.livekit_api_secret,
    );
    let options = UpdateParticipantOptions {
        permission: Some(permission(moderation)),
        ..Default::default()
    };
    match client.update_participant(room, identity, options).await {
        Ok(_) => Ok(()),
        Err(ServiceError::Twirp(TwirpError::Twirp(e))) if e.code == TwirpErrorCode::NOT_FOUND => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_follow_the_moderation() {
        let free = permission(Moderation::default());
        assert!(free.can_publish && free.can_subscribe && free.can_publish_data);
        assert_eq!(free.can_publish_sources, [TrackSource::Microphone as i32]);
        let muted = permission(Moderation { muted: true, deafened: false });
        assert!(!muted.can_publish && muted.can_subscribe);
        let deafened = permission(Moderation { muted: false, deafened: true });
        assert!(!deafened.can_publish && !deafened.can_subscribe, "deafened is muted too");
    }

    #[test]
    fn the_api_is_on_http() {
        assert_eq!(http_url("wss://flux.example/rtc/"), "https://flux.example/rtc");
        assert_eq!(http_url("ws://localhost:7880"), "http://localhost:7880");
        assert_eq!(http_url("http://localhost:7880"), "http://localhost:7880");
    }
}
