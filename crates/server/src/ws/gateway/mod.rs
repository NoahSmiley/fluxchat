//! In-memory state of the gateway: connected clients, what they subscribe to,
//! and who is in which voice channel.
//!
//! Lock order: `channel_subs`, `dm_subs`, `clients`, `voice_participants`.
//! Anything holding more than one of these takes them in that order.
//! `room_passes`, `cleanup_timers` and the e2ee relay's lock (`e2ee`) are only
//! ever held alone. The relay hears of every voice join and leave once the
//! voice locks are released, and sends through the connections' queues
//! without taking any gateway lock.

mod broadcast;
mod outbox;
mod voice;

pub use outbox::{Outbox, OutboxReceiver, DEFAULT_LIMIT as DEFAULT_OUTBOX_LIMIT};
pub use voice::{LeftVoice, VoiceJoined};

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tokio::task::JoinHandle;

use crate::e2ee::{E2eeRelay, E2eeTiming};
use crate::ws::events::{ActivityInfo, ServerEvent};

pub type ClientId = u64;

/// One WebSocket connection. A user may have several.
pub struct ConnectedClient {
    pub user_id: String,
    pub username: String,
    /// Serialized events waiting to be written to the socket, up to a limit. An
    /// event sent to many connections is serialized once and shared (`Utf8Bytes`
    /// clones are reference counts, not copies).
    pub outbox: Outbox,
    pub voice_channel_id: Option<String>,
    pub activity: Option<ActivityInfo>,
    pub status: String,
    /// The session token it signed in with: removing a computer closes its connections.
    pub session: Option<String>,
}

struct Participant {
    /// The connection that is in the call. The user's other connections
    /// (another window or device) are not.
    client_id: ClientId,
    username: String,
    /// When they joined, as a gateway-wide sequence number: rooms list people
    /// in join order and pass to whoever has been in longest.
    joined: u64,
    exit_sound_url: Option<String>,
    /// The connection dropped and the seat is held for the grace period
    /// (voice.rs): it is no longer registered.
    held: bool,
    /// Server mute and deafen, as the voice join and moderators set them.
    moderation: crate::voice_moderation::Moderation,
}

#[derive(Default)]
pub struct GatewayState {
    next_id: AtomicU64,
    pub clients: RwLock<HashMap<ClientId, ConnectedClient>>,
    pub channel_subs: Subscribers,
    pub dm_subs: Subscribers,
    /// Voice channel id to its participants, by user id.
    voice_participants: RwLock<HashMap<String, HashMap<String, Participant>>>,
    /// Pending deletions of empty rooms, by channel id.
    cleanup_timers: RwLock<HashMap<String, JoinHandle<()>>>,
    /// Locked room id to the users let in without being its runner or an
    /// admin (knock accepted, invited from inside, moved by an admin). Kept
    /// until the room closes, so a reconnect doesn't need a second knock.
    room_passes: RwLock<HashMap<String, HashSet<String>>>,
    next_join: AtomicU64,
    /// The calls' end-to-end encryption groups (docs/E2EE.md).
    pub e2ee: E2eeRelay,
}

/// Channel (or DM channel) id to the clients subscribed to it.
#[derive(Default)]
pub struct Subscribers(pub RwLock<HashMap<String, HashSet<ClientId>>>);

impl Subscribers {
    pub async fn add(&self, key: &str, client_id: ClientId) {
        let mut subs = self.0.write().await;
        subs.entry(key.to_string()).or_default().insert(client_id);
    }

    /// Takes `client_id` off `key`'s set, dropping the set once empty.
    pub async fn remove(&self, key: &str, client_id: ClientId) {
        let mut subs = self.0.write().await;
        if let Some(set) = subs.get_mut(key) {
            set.remove(&client_id);
            if set.is_empty() {
                subs.remove(key);
            }
        }
    }
}

impl GatewayState {
    pub fn new(timing: E2eeTiming) -> Self {
        Self {
            e2ee: E2eeRelay::new(timing),
            ..Self::default()
        }
    }

    pub async fn grant_room_pass(&self, channel_id: &str, user_id: &str) {
        self.room_passes
            .write()
            .await
            .entry(channel_id.to_string())
            .or_default()
            .insert(user_id.to_string());
    }

    pub async fn has_room_pass(&self, channel_id: &str, user_id: &str) -> bool {
        self.room_passes
            .read()
            .await
            .get(channel_id)
            .is_some_and(|users| users.contains(user_id))
    }

    pub fn next_client_id(&self) -> ClientId {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    pub async fn register(
        &self,
        client_id: ClientId,
        user_id: String,
        username: String,
        outbox: Outbox,
        status: String,
    ) {
        let client = ConnectedClient {
            user_id,
            username,
            outbox,
            voice_channel_id: None,
            activity: None,
            status,
            session: None,
        };
        self.clients.write().await.insert(client_id, client);
    }

    /// Records which session a connection signed in with.
    pub async fn set_session(&self, client_id: ClientId, session: String) {
        if let Some(client) = self.clients.write().await.get_mut(&client_id) {
            client.session = Some(session);
        }
    }

    /// Closes every connection signed in with one of `sessions` (they were revoked).
    pub async fn close_sessions(&self, sessions: &[String]) {
        for client in self.clients.read().await.values() {
            if client.session.as_ref().is_some_and(|s| sessions.contains(s)) {
                client.outbox.close();
            }
        }
    }

    /// Removes a client with its subscriptions and voice channel membership.
    pub async fn unregister(&self, client_id: ClientId) -> Option<ConnectedClient> {
        let client = self.clients.write().await.remove(&client_id)?;
        for subs in [&self.channel_subs, &self.dm_subs] {
            subs.0.write().await.retain(|_, ids| {
                ids.remove(&client_id);
                !ids.is_empty()
            });
        }
        if let Some(channel_id) = &client.voice_channel_id {
            let mut voice = self.voice_participants.write().await;
            voice::take_participant(&mut voice, channel_id, &client.user_id, client_id);
        }
        self.e2ee.connection_closed(client_id);
        Some(client)
    }

    /// Whether the user has any connection open.
    pub async fn is_connected(&self, user_id: &str) -> bool {
        self.clients
            .read()
            .await
            .values()
            .any(|client| client.user_id == user_id)
    }

    /// Takes every connection of the user off these channels: they are no longer in the server
    /// that has them.
    pub async fn unsubscribe_user(&self, user_id: &str, channel_ids: &[String]) {
        let mut subs = self.channel_subs.0.write().await;
        let clients = self.clients.read().await;
        let theirs: HashSet<ClientId> = clients
            .iter()
            .filter(|(_, client)| client.user_id == user_id)
            .map(|(id, _)| *id)
            .collect();
        for channel_id in channel_ids {
            if let Some(set) = subs.get_mut(channel_id) {
                set.retain(|id| !theirs.contains(id));
                if set.is_empty() {
                    subs.remove(channel_id);
                }
            }
        }
    }

    /// Whether any of the user's connections has the DM open.
    pub async fn is_user_subscribed_to_dm(&self, user_id: &str, dm_channel_id: &str) -> bool {
        let subs = self.dm_subs.0.read().await;
        let clients = self.clients.read().await;
        subs.get(dm_channel_id).is_some_and(|ids| {
            ids.iter()
                .filter_map(|id| clients.get(id))
                .any(|client| client.user_id == user_id)
        })
    }

    pub async fn set_activity(&self, client_id: ClientId, activity: Option<ActivityInfo>) {
        if let Some(client) = self.clients.write().await.get_mut(&client_id) {
            client.activity = activity;
        }
    }

    /// The activity one of the user's connections reports, if any does.
    pub async fn activity_of(&self, user_id: &str) -> Option<ActivityInfo> {
        self.clients
            .read()
            .await
            .values()
            .filter(|c| c.user_id == user_id)
            .find_map(|c| c.activity.clone())
    }

    /// The current activity of each user that has one, taken from one of their connections.
    pub async fn activities(&self) -> Vec<(String, ActivityInfo)> {
        let clients = self.clients.read().await;
        let mut seen = HashSet::new();
        clients
            .values()
            .filter_map(|c| Some((&c.user_id, c.activity.as_ref()?)))
            .filter(|(user_id, _)| seen.insert(*user_id))
            .map(|(user_id, activity)| (user_id.clone(), activity.clone()))
            .collect()
    }

    /// A status is the user's, not a connection's: it changes on all of their connections.
    pub async fn set_status(&self, user_id: &str, status: &str) {
        let mut clients = self.clients.write().await;
        for client in clients.values_mut().filter(|c| c.user_id == user_id) {
            client.status = status.to_string();
        }
    }

    /// `(user_id, status)` for each connected user who is not invisible, taken
    /// from one of their connections.
    pub async fn online_user_statuses(&self) -> Vec<(String, String)> {
        let clients = self.clients.read().await;
        let mut seen = HashSet::new();
        clients
            .values()
            .filter(|c| seen.insert(&c.user_id) && c.status != "invisible")
            .map(|c| (c.user_id.clone(), c.status.clone()))
            .collect()
    }

    pub async fn voice_channel_of(&self, client_id: ClientId) -> Option<String> {
        self.clients
            .read()
            .await
            .get(&client_id)?
            .voice_channel_id
            .clone()
    }

    /// Deletes the room once it has stayed empty for `delay` (plus a few
    /// seconds' recheck), unless cancelled by someone joining.
    pub async fn schedule_room_cleanup(
        self: &Arc<Self>,
        channel_id: String,
        delay: Duration,
        db: sqlx::SqlitePool,
    ) {
        let mut timers = self.cleanup_timers.write().await;
        if let Some(previous) = timers.remove(&channel_id) {
            previous.abort();
        }

        let gateway = Arc::clone(self);
        let room_id = channel_id.clone();
        let timer = tokio::spawn(async move {
            for wait in [delay, Duration::from_secs(5)] {
                tokio::time::sleep(wait).await;
                if !gateway
                    .voice_channel_participants(&room_id)
                    .await
                    .is_empty()
                {
                    return;
                }
            }
            if let Err(e) = gateway.delete_room(&db, &room_id).await {
                tracing::error!("Cleaning up room {room_id}: {e}");
            }
            gateway.cleanup_timers.write().await.remove(&room_id);
        });
        timers.insert(channel_id, timer);
    }

    async fn delete_room(&self, db: &sqlx::SqlitePool, channel_id: &str) -> sqlx::Result<()> {
        let room: Option<(i64, String)> =
            sqlx::query_as("SELECT is_room, server_id FROM channels WHERE id = ?")
                .bind(channel_id)
                .fetch_optional(db)
                .await?;
        let Some((1, server_id)) = room else {
            return Ok(());
        };

        tracing::info!("Cleaning up empty temporary room {channel_id}");
        self.room_passes.write().await.remove(channel_id);
        self.e2ee.channel_cleared(channel_id);
        crate::db::delete_channel(db, channel_id).await?;
        self.broadcast_all(&ServerEvent::RoomDeleted {
            channel_id: channel_id.to_string(),
            server_id,
        })
        .await;
        Ok(())
    }

    pub async fn cancel_room_cleanup(&self, channel_id: &str) {
        if let Some(timer) = self.cleanup_timers.write().await.remove(channel_id) {
            timer.abort();
        }
    }
}
