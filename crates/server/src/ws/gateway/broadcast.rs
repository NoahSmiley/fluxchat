use axum::extract::ws::Utf8Bytes;
use std::collections::HashSet;

use super::{ClientId, GatewayState};
use crate::ws::events::ServerEvent;

/// The event as JSON, made once; each recipient's queue gets a reference to it.
fn encode(event: &ServerEvent) -> Option<Utf8Bytes> {
    serde_json::to_string(event)
        .map(Utf8Bytes::from)
        .inspect_err(|e| tracing::error!("Serializing {event:?}: {e}"))
        .ok()
}

// A send never waits: an event for a connection that is closing, or too far
// behind (outbox.rs, which then closes it), is dropped.
impl GatewayState {
    /// Sends to the clients subscribed to a channel.
    pub async fn broadcast_channel(
        &self,
        channel_id: &str,
        event: &ServerEvent,
        exclude: Option<ClientId>,
    ) {
        let Some(text) = encode(event) else { return };
        let subs = self.channel_subs.0.read().await;
        let clients = self.clients.read().await;
        for id in subs.get(channel_id).into_iter().flatten() {
            if Some(*id) != exclude {
                if let Some(client) = clients.get(id) {
                    client.outbox.send(text.clone());
                }
            }
        }
    }

    /// Sends to the clients that have a DM channel open.
    pub async fn broadcast_dm(&self, dm_channel_id: &str, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        let subs = self.dm_subs.0.read().await;
        let clients = self.clients.read().await;
        for id in subs.get(dm_channel_id).into_iter().flatten() {
            if let Some(client) = clients.get(id) {
                client.outbox.send(text.clone());
            }
        }
    }

    /// Sends to everyone, unless the user has a connection open; returns whether it went. The
    /// check and the sends hold the lock connections register under, so one opening at the same
    /// moment either stops the event or registers after it (and announces itself after it).
    pub async fn broadcast_unless_connected(&self, user_id: &str, event: &ServerEvent) -> bool {
        let clients = self.clients.read().await;
        if clients.values().any(|c| c.user_id == user_id) {
            return false;
        }
        let Some(text) = encode(event) else {
            return false;
        };
        for client in clients.values() {
            client.outbox.send(text.clone());
        }
        true
    }

    pub async fn broadcast_all(&self, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        for client in self.clients.read().await.values() {
            client.outbox.send(text.clone());
        }
    }

    pub async fn send_to(&self, client_id: ClientId, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        if let Some(client) = self.clients.read().await.get(&client_id) {
            client.outbox.send(text);
        }
    }

    /// Sends to every connection of the user.
    pub async fn send_to_user(&self, user_id: &str, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        for client in self.clients.read().await.values() {
            if client.user_id == user_id {
                client.outbox.send(text.clone());
            }
        }
    }

    /// Sends to every connection of the user that isn't signed in with `session`: their other
    /// devices, when that session made the change.
    pub async fn send_to_user_elsewhere(&self, user_id: &str, session: &str, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        for client in self.clients.read().await.values() {
            if client.user_id == user_id && client.session.as_deref() != Some(session) {
                client.outbox.send(text.clone());
            }
        }
    }

    /// Sends to the connection `client_id` if it is one of the user's.
    pub async fn send_to_own_connection(
        &self,
        user_id: &str,
        client_id: ClientId,
        event: &ServerEvent,
    ) {
        let Some(text) = encode(event) else { return };
        if let Some(client) = self.clients.read().await.get(&client_id) {
            if client.user_id == user_id {
                client.outbox.send(text);
            }
        }
    }

    /// Sends to every connection of the given users, except `exclude`.
    pub async fn send_to_users(
        &self,
        user_ids: &HashSet<String>,
        event: &ServerEvent,
        exclude: Option<ClientId>,
    ) {
        let Some(text) = encode(event) else { return };
        for (id, client) in self.clients.read().await.iter() {
            if Some(*id) != exclude && user_ids.contains(&client.user_id) {
                client.outbox.send(text.clone());
            }
        }
    }
}
