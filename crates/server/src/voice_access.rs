//! Who may be in a call's LiveKit rooms, and taking out whoever may not (docs/E2EE.md, "Who is
//! heard").
//!
//! The call's encryption keeps a former member from hearing or being heard (the clients play
//! and show only the group's members, and the group re-keys when someone leaves), but LiveKit
//! itself would let them back in for as long as a token of theirs lasts. So:
//!
//! - Voice tokens (`POST /api/voice/token`) last [`TOKEN_TTL`], ten minutes, not LiveKit's six
//!   hours. They are for connecting: a client asks for a fresh one each time it joins. LiveKit
//!   hands a connected participant a refreshed token as it joins and every five minutes after
//!   (ten minutes' worth, the same grants; measured with livekit-server 1.9.11), which its SDK
//!   keeps for its own reconnects, so a call lasts as long as it needs to.
//! - When someone leaves a call (a leave, a drop whose grace ran out, a move to another channel,
//!   an admin's move, being removed from the server or the room), their identities are removed
//!   from both of its rooms through LiveKit's RoomService (`RemoveParticipant`): `<userId>` in
//!   the voice room, and `<userId>`, `<userId>-stream` and `<userId>-viewer` in the screen room.
//!   LiveKit tells their app not to reconnect, and they get no more refreshed tokens.
//! - A deleted voice channel's rooms are deleted (`DeleteRoom`).
//! - Every [`SWEEP_EVERY`] the server lists LiveKit's rooms and removes anyone there who isn't
//!   entitled, seen so on two sweeps in a row: someone back with a token from before they left
//!   is out again within a minute, until it expires.
//!
//! Entitled: in the call as the gateway has it (a seat held after a drop included), or issued a
//! token for it after they last left it, within [`TOKEN_TTL`] (on the way in: the desktop app
//! connects to LiveKit before it tells the gateway it joined). Rooms that aren't a voice
//! channel's are left alone, and nobody is swept in the first [`STARTUP_GRACE`] after a start,
//! while the clients tell the new gateway where they are.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use livekit_api::services::room::RoomClient;
use livekit_api::services::{ServiceError, TwirpError, TwirpErrorCode};

use crate::config::Config;
use crate::routes::voice::{screen_room, stream_identity, viewer_identity};
use crate::ws::gateway::GatewayState;

/// How long a voice token lets its holder connect.
pub const TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
/// How often LiveKit's rooms are checked for people who aren't entitled.
pub const SWEEP_EVERY: Duration = Duration::from_secs(30);
/// No sweep removes anyone this long after the server starts.
pub const STARTUP_GRACE: Duration = Duration::from_secs(120);

const SCREEN_SUFFIX: &str = ":screen";

/// When each user was last issued a token for each call, and last left it.
#[derive(Clone)]
pub struct VoiceAccess {
    inner: Arc<Mutex<Inner>>,
    started: Instant,
}

impl Default for VoiceAccess {
    fn default() -> Self {
        Self {
            inner: Arc::default(),
            started: Instant::now(),
        }
    }
}

#[derive(Default)]
struct Inner {
    /// By (channel id, user id).
    calls: HashMap<(String, String), Access>,
    /// (room, identity) not entitled on the last sweep.
    suspects: HashSet<(String, String)>,
}

#[derive(Clone, Copy, Default)]
struct Access {
    issued: Option<Instant>,
    left: Option<Instant>,
}

impl VoiceAccess {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `user_id` was issued a token for `channel_id`'s rooms.
    pub fn issued(&self, channel_id: &str, user_id: &str) {
        let mut inner = self.lock();
        inner
            .calls
            .entry((channel_id.to_string(), user_id.to_string()))
            .or_default()
            .issued = Some(Instant::now());
    }

    /// `user_id` left the call in `channel_id`.
    pub fn left(&self, channel_id: &str, user_id: &str) {
        let mut inner = self.lock();
        inner
            .calls
            .entry((channel_id.to_string(), user_id.to_string()))
            .or_default()
            .left = Some(Instant::now());
    }

    /// Issued a token for the call since they last left it, still good.
    fn joining(&self, channel_id: &str, user_id: &str) -> bool {
        let inner = self.lock();
        let Some(access) = inner
            .calls
            .get(&(channel_id.to_string(), user_id.to_string()))
        else {
            return false;
        };
        match (access.issued, access.left) {
            (Some(issued), left) => {
                issued.elapsed() < TOKEN_TTL && left.is_none_or(|left| issued > left)
            }
            (None, _) => false,
        }
    }

    /// Drops what no longer matters: tokens long expired, with no leave since.
    fn prune(&self) {
        let mut inner = self.lock();
        inner.calls.retain(|_, access| {
            let last = access.issued.max(access.left);
            last.is_some_and(|t| t.elapsed() < TOKEN_TTL * 2)
        });
    }
}

/// Whether `user_id` may be in `channel_id`'s LiveKit rooms now.
pub async fn entitled(
    gateway: &GatewayState,
    access: &VoiceAccess,
    channel_id: &str,
    user_id: &str,
) -> bool {
    gateway
        .voice_connection(channel_id, user_id)
        .await
        .is_some()
        || access.joining(channel_id, user_id)
}

/// The voice channel a LiveKit room belongs to, and whether it is the screen room.
fn channel_of(room: &str) -> (&str, bool) {
    match room.strip_suffix(SCREEN_SUFFIX) {
        Some(channel) => (channel, true),
        None => (room, false),
    }
}

/// The user a LiveKit identity speaks for: `<userId>`, `<userId>-stream`, `<userId>-viewer`.
fn user_of(identity: &str) -> &str {
    ["-stream", "-viewer"]
        .iter()
        .find_map(|suffix| identity.strip_suffix(suffix).filter(|u| !u.is_empty()))
        .unwrap_or(identity)
}

/// LIVEKIT_URL (what clients connect to) as the HTTP address of its API.
pub fn http_url(livekit_url: &str) -> String {
    let url = livekit_url.trim_end_matches('/');
    if let Some(rest) = url.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = url.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        url.to_string()
    }
}

/// LiveKit's RoomService with the server's key, if it has one.
pub fn room_client(config: &Config) -> Option<RoomClient> {
    if config.livekit_api_key.is_empty() || config.livekit_api_secret.is_empty() {
        return None;
    }
    Some(RoomClient::with_api_key(
        &http_url(&config.livekit_url),
        &config.livekit_api_key,
        &config.livekit_api_secret,
    ))
}

fn not_found(e: &ServiceError) -> bool {
    matches!(e, ServiceError::Twirp(TwirpError::Twirp(e)) if e.code == TwirpErrorCode::NOT_FOUND)
}

/// The rooms and identities `user_id` may have in `channel_id`'s call.
fn identities(channel_id: &str, user_id: &str) -> [(String, String); 4] {
    let screen = screen_room(channel_id);
    [
        (channel_id.to_string(), user_id.to_string()),
        (screen.clone(), user_id.to_string()),
        (screen.clone(), stream_identity(user_id)),
        (screen, viewer_identity(user_id)),
    ]
}

/// `user_id` left the call in `channel_id`: noted, and unless they are entitled again by the
/// time it runs (back already), removed from its LiveKit rooms in the background.
pub fn left_call(
    config: &Config,
    gateway: &Arc<GatewayState>,
    access: &VoiceAccess,
    channel_id: &str,
    user_id: &str,
) {
    access.left(channel_id, user_id);
    let Some(client) = room_client(config) else {
        return;
    };
    let (gateway, access) = (gateway.clone(), access.clone());
    let (channel_id, user_id) = (channel_id.to_string(), user_id.to_string());
    tokio::spawn(async move {
        if entitled(&gateway, &access, &channel_id, &user_id).await {
            return;
        }
        for (room, identity) in identities(&channel_id, &user_id) {
            match client.remove_participant(&room, &identity).await {
                Ok(()) => tracing::info!(
                    "Removed {identity} from LiveKit room {room}: they left the call"
                ),
                Err(e) if not_found(&e) => {}
                Err(e) => tracing::warn!("Removing {identity} from LiveKit room {room}: {e}"),
            }
        }
    });
}

/// A voice channel was deleted: its LiveKit rooms go, with everyone in them.
pub fn channel_deleted(config: &Config, channel_id: &str) {
    let Some(client) = room_client(config) else {
        return;
    };
    let channel_id = channel_id.to_string();
    tokio::spawn(async move {
        for room in [channel_id.clone(), screen_room(&channel_id)] {
            match client.delete_room(&room).await {
                Ok(()) => tracing::info!("Deleted LiveKit room {room}: its channel was deleted"),
                Err(e) if not_found(&e) => {}
                Err(e) => tracing::warn!("Deleting LiveKit room {room}: {e}"),
            }
        }
    });
}

/// One look at LiveKit's rooms: removes everyone not entitled now who wasn't on the last look
/// either. Returns who was removed, as (room, identity).
pub async fn sweep(
    client: &RoomClient,
    gateway: &GatewayState,
    access: &VoiceAccess,
    voice_channels: &HashSet<String>,
) -> Result<Vec<(String, String)>, ServiceError> {
    access.prune();
    let rooms = client.list_rooms(Vec::new()).await?;
    let mut suspects = HashSet::new();
    let mut removed = Vec::new();
    for room in rooms {
        let (channel_id, _) = channel_of(&room.name);
        if !voice_channels.contains(channel_id) {
            continue;
        }
        let participants = match client.list_participants(&room.name).await {
            Ok(p) => p,
            Err(e) if not_found(&e) => continue,
            Err(e) => return Err(e),
        };
        for participant in participants {
            let user_id = user_of(&participant.identity);
            if entitled(gateway, access, channel_id, user_id).await {
                continue;
            }
            let key = (room.name.clone(), participant.identity.clone());
            let seen_before = access.lock().suspects.contains(&key);
            if !seen_before {
                suspects.insert(key);
                continue;
            }
            match client
                .remove_participant(&room.name, &participant.identity)
                .await
            {
                Ok(()) => removed.push(key),
                Err(e) if not_found(&e) => {}
                Err(e) => tracing::warn!(
                    "Removing {} from LiveKit room {}: {e}",
                    participant.identity,
                    room.name
                ),
            }
        }
    }
    access.lock().suspects = suspects;
    Ok(removed)
}

/// Sweeps LiveKit's rooms every [`SWEEP_EVERY`], from [`STARTUP_GRACE`] after the start on.
pub fn spawn_sweeper(state: Arc<crate::AppState>) {
    let Some(client) = room_client(&state.config) else {
        return;
    };
    tokio::spawn(async move {
        let since_start = state.voice_access.started.elapsed();
        tokio::time::sleep(STARTUP_GRACE.saturating_sub(since_start)).await;
        let mut every = tokio::time::interval(SWEEP_EVERY);
        loop {
            every.tick().await;
            let voice_channels: HashSet<String> =
                match sqlx::query_scalar("SELECT id FROM channels WHERE type = 'voice'")
                    .fetch_all(&state.db)
                    .await
                {
                    Ok(ids) => ids.into_iter().collect(),
                    Err(e) => {
                        tracing::warn!("Listing voice channels to check LiveKit's rooms: {e}");
                        continue;
                    }
                };
            match sweep(
                &client,
                &state.gateway,
                &state.voice_access,
                &voice_channels,
            )
            .await
            {
                Ok(removed) => {
                    for (room, identity) in removed {
                        tracing::info!(
                            "Removed {identity} from LiveKit room {room}: not in its call"
                        );
                    }
                }
                Err(e) => tracing::warn!("Checking who is in LiveKit's rooms: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rooms_and_identities_map_to_calls_and_users() {
        assert_eq!(channel_of("abc"), ("abc", false));
        assert_eq!(channel_of("abc:screen"), ("abc", true));
        assert_eq!(user_of("u1"), "u1");
        assert_eq!(user_of("u1-stream"), "u1");
        assert_eq!(user_of("u1-viewer"), "u1");
        assert_eq!(user_of("-stream"), "-stream");
        assert_eq!(
            identities("c", "u").map(|(r, i)| format!("{r}/{i}")),
            [
                "c/u",
                "c:screen/u",
                "c:screen/u-stream",
                "c:screen/u-viewer"
            ]
        );
    }

    #[test]
    fn a_token_counts_until_its_holder_leaves_or_it_expires() {
        let access = VoiceAccess::default();
        assert!(!access.joining("c", "u"));
        access.issued("c", "u");
        assert!(access.joining("c", "u"));
        assert!(!access.joining("c", "v"));
        assert!(!access.joining("d", "u"));
        // Left after the token: it no longer lets them in.
        std::thread::sleep(Duration::from_millis(2));
        access.left("c", "u");
        assert!(!access.joining("c", "u"));
        // A new token after leaving does.
        std::thread::sleep(Duration::from_millis(2));
        access.issued("c", "u");
        assert!(access.joining("c", "u"));
        // Expired.
        access
            .lock()
            .calls
            .get_mut(&("c".into(), "u".into()))
            .unwrap()
            .issued = Instant::now().checked_sub(TOKEN_TTL + Duration::from_secs(1));
        assert!(!access.joining("c", "u"));
    }

    #[test]
    fn the_api_is_on_http() {
        assert_eq!(
            http_url("wss://flux.example/rtc/"),
            "https://flux.example/rtc"
        );
        assert_eq!(http_url("ws://localhost:7880"), "http://localhost:7880");
        assert_eq!(http_url("http://localhost:7880"), "http://localhost:7880");
    }
}
