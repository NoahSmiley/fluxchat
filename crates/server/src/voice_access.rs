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
//!   LiveKit tells their app not to reconnect, and they get no more refreshed tokens. LiveKit
//!   removes by identity, so a user who comes back is never removed: not once they have been
//!   issued a token for the call since the leave, joined it on the gateway, or are in it. That
//!   is checked right before each call, and no token is issued between a check and its call
//!   (`left_call`).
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
//!
//! With several voice servers (crate::voice_servers) each is swept by itself, so one that is down
//! holds up no other, and someone entitled to a call is so only on the server the call is on.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use livekit_api::services::room::RoomClient;
use livekit_api::services::{ServiceError, TwirpError, TwirpErrorCode};

use crate::routes::voice::{screen_room, stream_identity, viewer_identity};
use crate::voice_servers::{VoiceServer, VoiceServers};
use crate::ws::gateway::GatewayState;

/// How long a voice token lets its holder connect.
pub const TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
/// How often LiveKit's rooms are checked for people who aren't entitled.
pub const SWEEP_EVERY: Duration = Duration::from_secs(30);
/// No sweep removes anyone this long after the server starts.
pub const STARTUP_GRACE: Duration = Duration::from_secs(120);

/// The token life and the sweep's pace: [`TOKEN_TTL`], [`SWEEP_EVERY`] and [`STARTUP_GRACE`],
/// unless a test deployment (an auth secret starting `test-` or `e2e-`) sets
/// `FLUX_TEST_VOICE_TOKEN_TTL_SECS`, `FLUX_TEST_VOICE_SWEEP_SECS` or
/// `FLUX_TEST_VOICE_SWEEP_GRACE_SECS`, so a test can outlive a token (ios/scripts/voicetest.sh).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timing {
    pub token_ttl: Duration,
    pub sweep_every: Duration,
    pub startup_grace: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            token_ttl: TOKEN_TTL,
            sweep_every: SWEEP_EVERY,
            startup_grace: STARTUP_GRACE,
        }
    }
}

impl Timing {
    /// The test overrides, read only for a test deployment.
    pub fn from_env(test_deployment: bool) -> Self {
        let defaults = Self::default();
        if !test_deployment {
            return defaults;
        }
        let secs = |name: &str, default: Duration| {
            std::env::var(name)
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .map_or(default, Duration::from_secs)
        };
        Self {
            token_ttl: secs("FLUX_TEST_VOICE_TOKEN_TTL_SECS", defaults.token_ttl),
            sweep_every: secs("FLUX_TEST_VOICE_SWEEP_SECS", defaults.sweep_every)
                .max(Duration::from_secs(1)),
            startup_grace: secs("FLUX_TEST_VOICE_SWEEP_GRACE_SECS", defaults.startup_grace),
        }
    }
}

const SCREEN_SUFFIX: &str = ":screen";

/// The longest a token request waits for a removal of the same user from the same call that is
/// under way (`left_call`). Bounded: a removal holds its turn for at most four calls of
/// [`REMOVE_TIMEOUT`] each.
const ISSUE_WAITS_AT_MOST: Duration = Duration::from_secs(10);
/// The longest one RemoveParticipant may take before the removal goes on without it.
const REMOVE_TIMEOUT: Duration = Duration::from_secs(2);
/// The longest one sweep of a voice server may take: one that stops answering is tried again on
/// the next.
const SWEEP_TIMEOUT: Duration = Duration::from_secs(20);

/// When each user was last issued a token for each call, and last left it.
#[derive(Clone)]
pub struct VoiceAccess {
    inner: Arc<Mutex<Inner>>,
    started: Instant,
    timing: Timing,
}

impl Default for VoiceAccess {
    fn default() -> Self {
        Self::new(Timing::default())
    }
}

#[derive(Default)]
struct Inner {
    /// By (channel id, user id).
    calls: HashMap<(String, String), Access>,
    /// By voice server, (room, identity) not entitled on its last sweep.
    suspects: HashMap<String, HashSet<(String, String)>>,
    /// When anyone was last issued a token for each call that was then being placed.
    placed: HashMap<String, Instant>,
}

#[derive(Clone, Default)]
struct Access {
    issued: Option<Instant>,
    left: Option<Instant>,
    /// Moved on by every token issued for the call and every join of it on the gateway. A leave's
    /// removal goes ahead only while it is what it was at the leave: anything since is the user
    /// coming back, and their new session is never taken out.
    generation: u64,
    /// Held by a leave's removal across its checks and its calls to LiveKit, and by a token being
    /// issued: no token is handed out between a removal's check and the call it makes on it.
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl VoiceAccess {
    pub fn new(timing: Timing) -> Self {
        Self {
            inner: Arc::default(),
            started: Instant::now(),
            timing,
        }
    }

    pub fn timing(&self) -> Timing {
        self.timing
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// What is kept for `user_id` in `channel_id`'s call, made if need be. Under `inner`'s lock.
    fn access<'a>(inner: &'a mut Inner, channel_id: &str, user_id: &str) -> &'a mut Access {
        inner
            .calls
            .entry((channel_id.to_string(), user_id.to_string()))
            .or_default()
    }

    /// `user_id` is being issued a token for `channel_id`'s rooms. Waits for a removal of them
    /// from that call that is under way (at most [`ISSUE_WAITS_AT_MOST`]), so the removal's last
    /// call to LiveKit lands before the token can be used: a rejoin's new session is never the
    /// one it takes out. Then the token counts as theirs, and as coming back.
    pub async fn issue(&self, channel_id: &str, user_id: &str) {
        let turn = Self::access(&mut self.lock(), channel_id, user_id)
            .turn
            .clone();
        let _turn = tokio::time::timeout(ISSUE_WAITS_AT_MOST, turn.lock_owned()).await;
        let mut inner = self.lock();
        let access = Self::access(&mut inner, channel_id, user_id);
        access.issued = Some(Instant::now());
        access.generation += 1;
    }

    /// `user_id` joined the call in `channel_id` on the gateway: back, as far as a removal for an
    /// earlier leave is concerned.
    pub fn joined(&self, channel_id: &str, user_id: &str) {
        Self::access(&mut self.lock(), channel_id, user_id).generation += 1;
    }

    /// `user_id` left the call in `channel_id`. Returns the generation at the leave, for
    /// `left_call` to compare with before each removal.
    pub fn left(&self, channel_id: &str, user_id: &str) -> u64 {
        let mut inner = self.lock();
        let access = Self::access(&mut inner, channel_id, user_id);
        access.left = Some(Instant::now());
        access.generation
    }

    fn generation(&self, channel_id: &str, user_id: &str) -> u64 {
        Self::access(&mut self.lock(), channel_id, user_id).generation
    }

    /// The turn a removal of `user_id` from `channel_id`'s call, or a token for it, takes.
    fn turn(&self, channel_id: &str, user_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        Self::access(&mut self.lock(), channel_id, user_id)
            .turn
            .clone()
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
                issued.elapsed() < self.timing.token_ttl && left.is_none_or(|left| issued > left)
            }
            (None, _) => false,
        }
    }

    /// A call in `channel_id` was just placed for someone about to get a token for it.
    pub fn note_issued(&self, channel_id: &str) {
        self.lock().placed.insert(channel_id.to_string(), Instant::now());
    }

    /// Whether anyone was issued a token for `channel_id`'s call that recently.
    pub fn issued_within(&self, channel_id: &str, within: Duration) -> bool {
        let inner = self.lock();
        let recent = |at: &Instant| at.elapsed() < within;
        inner.placed.get(channel_id).is_some_and(recent)
            || inner
                .calls
                .iter()
                .any(|((channel, _), access)| channel == channel_id && access.issued.as_ref().is_some_and(recent))
    }

    /// Just after a start, while the clients tell the new gateway where they are.
    pub fn starting(&self) -> bool {
        self.started.elapsed() < self.timing.startup_grace
    }

    /// Drops what no longer matters: tokens long expired, with no leave since.
    fn prune(&self) {
        let mut inner = self.lock();
        inner.placed.retain(|_, at| at.elapsed() < self.timing.token_ttl);
        inner.calls.retain(|_, access| {
            let last = access.issued.max(access.left);
            last.is_some_and(|t| t.elapsed() < self.timing.token_ttl * 2)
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

/// `user_id` left the call in `channel_id`: noted, and removed from its LiveKit rooms in the
/// background, unless they come back first.
///
/// LiveKit removes by identity, so a removal that lands after the same user's rejoin took out
/// the new session (the app leaves and joins again at once: its old sessions are already gone,
/// and its new ones are what a late RemoveParticipant finds). So the removal holds the user's
/// turn for the call across all of it, and checks before each call that nothing has happened
/// since the leave: no token issued (`VoiceAccess::issue` waits for the turn, so none can be
/// between a check and its call), no join on the gateway, and they aren't in the call. Once they
/// are back, the identities not yet removed are left alone; a session the leave was meant to end
/// and that is still there is then the sweep's to judge.
pub fn left_call(
    servers: &VoiceServers,
    gateway: &Arc<GatewayState>,
    access: &VoiceAccess,
    channel_id: &str,
    user_id: &str,
) {
    let generation = access.left(channel_id, user_id);
    let Some(client) = servers.of_call(channel_id).client() else {
        return;
    };
    let (gateway, access) = (gateway.clone(), access.clone());
    let (channel_id, user_id) = (channel_id.to_string(), user_id.to_string());
    tokio::spawn(async move {
        let turn = access.turn(&channel_id, &user_id);
        let _turn = turn.lock().await;
        for (room, identity) in identities(&channel_id, &user_id) {
            let back = access.generation(&channel_id, &user_id) != generation
                || gateway
                    .voice_connection(&channel_id, &user_id)
                    .await
                    .is_some();
            if back {
                tracing::info!(
                    "{user_id} is back in {channel_id} since leaving: not removing them from LiveKit"
                );
                return;
            }
            remove(&client, &room, &identity, "they left the call").await;
        }
    });
}

/// One RemoveParticipant, within [`REMOVE_TIMEOUT`]. Returns whether someone was removed.
async fn remove(client: &RoomClient, room: &str, identity: &str, why: &str) -> bool {
    match tokio::time::timeout(REMOVE_TIMEOUT, client.remove_participant(room, identity)).await {
        Ok(Ok(())) => {
            tracing::info!("Removed {identity} from LiveKit room {room}: {why}");
            true
        }
        Ok(Err(e)) if not_found(&e) => false,
        Ok(Err(e)) => {
            tracing::warn!("Removing {identity} from LiveKit room {room}: {e}");
            false
        }
        Err(_) => {
            tracing::warn!("Removing {identity} from LiveKit room {room}: no answer in time");
            false
        }
    }
}

/// A voice channel was deleted: its LiveKit rooms go, with everyone in them.
pub fn channel_deleted(servers: &VoiceServers, channel_id: &str) {
    let client = servers.of_call(channel_id).client();
    servers.forget(channel_id);
    let Some(client) = client else {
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

/// One look at the rooms of the LiveKit `client` reaches, `server_id`'s: removes everyone not
/// entitled now who wasn't on the last look either. Returns who was removed, as (room, identity).
pub async fn sweep(
    client: &RoomClient,
    server_id: &str,
    servers: &VoiceServers,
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
            if servers.may_be_on(channel_id, server_id)
                && entitled(gateway, access, channel_id, user_id).await
            {
                continue;
            }
            let key = (room.name.clone(), participant.identity.clone());
            let seen_before = access
                .lock()
                .suspects
                .get(server_id)
                .is_some_and(|suspects| suspects.contains(&key));
            if !seen_before {
                suspects.insert(key);
                continue;
            }
            // As for a leave: checked again in the user's turn, so no token can come between the
            // check and the call.
            let turn = access.turn(channel_id, user_id);
            let _turn = turn.lock().await;
            if servers.may_be_on(channel_id, server_id)
                && entitled(gateway, access, channel_id, user_id).await
            {
                continue;
            }
            if remove(client, &room.name, &participant.identity, "not in its call").await {
                removed.push(key);
            }
        }
    }
    access.lock().suspects.insert(server_id.to_string(), suspects);
    Ok(removed)
}

/// Sweeps every voice server's rooms every [`SWEEP_EVERY`], from [`STARTUP_GRACE`] after the
/// start on.
pub fn spawn_sweeper(state: Arc<crate::AppState>) {
    for server in state.voice_servers.all() {
        sweep_server(state.clone(), server.clone());
    }
}

fn sweep_server(state: Arc<crate::AppState>, server: VoiceServer) {
    let Some(client) = server.client() else {
        return;
    };
    tokio::spawn(async move {
        let timing = state.voice_access.timing;
        let since_start = state.voice_access.started.elapsed();
        tokio::time::sleep(timing.startup_grace.saturating_sub(since_start)).await;
        let mut every = tokio::time::interval(timing.sweep_every);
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
            let look = sweep(
                &client,
                &server.id,
                &state.voice_servers,
                &state.gateway,
                &state.voice_access,
                &voice_channels,
            );
            match tokio::time::timeout(SWEEP_TIMEOUT, look).await {
                // Each removal is logged as it is made.
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!("Checking who is in {}'s LiveKit rooms: {e}", server.id),
                Err(_) => tracing::warn!("Checking who is in {}'s LiveKit rooms: no answer in time", server.id),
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

    #[tokio::test]
    async fn a_token_waits_for_a_removal_under_way_and_counts_as_coming_back() {
        let access = VoiceAccess::default();
        let at_leave = access.left("c", "u");
        // A removal for the leave holds the user's turn.
        let held = access.turn("c", "u").lock_owned().await;
        let issuing = {
            let access = access.clone();
            tokio::spawn(async move { access.issue("c", "u").await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !issuing.is_finished(),
            "a token went out in the middle of a removal"
        );
        assert_eq!(access.generation("c", "u"), at_leave);
        // Another user's token doesn't wait for it.
        access.issue("c", "v").await;
        drop(held);
        issuing.await.unwrap();
        assert_ne!(access.generation("c", "u"), at_leave);
        // A join on the gateway counts as coming back too.
        let after_token = access.generation("c", "u");
        access.joined("c", "u");
        assert_ne!(access.generation("c", "u"), after_token);
    }

    #[tokio::test]
    async fn a_token_counts_until_its_holder_leaves_or_it_expires() {
        let access = VoiceAccess::default();
        assert!(!access.joining("c", "u"));
        access.issue("c", "u").await;
        assert!(access.joining("c", "u"));
        assert!(!access.joining("c", "v"));
        assert!(!access.joining("d", "u"));
        // Left after the token: it no longer lets them in.
        std::thread::sleep(Duration::from_millis(2));
        access.left("c", "u");
        assert!(!access.joining("c", "u"));
        // A new token after leaving does.
        std::thread::sleep(Duration::from_millis(2));
        access.issue("c", "u").await;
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
    fn only_a_test_deployment_takes_the_test_timing() {
        assert_eq!(Timing::from_env(false), Timing::default());
        let access = VoiceAccess::default();
        assert_eq!(access.timing().token_ttl, TOKEN_TTL);
        assert_eq!(access.timing().sweep_every, SWEEP_EVERY);
        assert_eq!(access.timing().startup_grace, STARTUP_GRACE);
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
