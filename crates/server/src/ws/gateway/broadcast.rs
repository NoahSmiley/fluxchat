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

// A send fails only when the client's connection is already closing, so
// failures are ignored.
impl GatewayState {
    /// Sends to the clients subscribed to a channel.
    pub async fn broadcast_channel(
        &self,
        channel_id: &str,
        event: &ServerEvent,
        exclude: Option<ClientId>,
    ) {
        let Some(text) = encode(event) else { return };
        let subs = self.channel_subs.read().await;
        let clients = self.clients.read().await;
        for id in subs.get(channel_id).into_iter().flatten() {
            if Some(*id) != exclude {
                if let Some(client) = clients.get(id) {
                    let _ = client.tx.send(text.clone());
                }
            }
        }
    }

    /// Sends to the clients that have a DM channel open.
    pub async fn broadcast_dm(&self, dm_channel_id: &str, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        let subs = self.dm_subs.read().await;
        let clients = self.clients.read().await;
        for id in subs.get(dm_channel_id).into_iter().flatten() {
            if let Some(client) = clients.get(id) {
                let _ = client.tx.send(text.clone());
            }
        }
    }

    pub async fn broadcast_all(&self, event: &ServerEvent, exclude: Option<ClientId>) {
        let Some(text) = encode(event) else { return };
        for (id, client) in self.clients.read().await.iter() {
            if Some(*id) != exclude {
                let _ = client.tx.send(text.clone());
            }
        }
    }

    pub async fn send_to(&self, client_id: ClientId, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        if let Some(client) = self.clients.read().await.get(&client_id) {
            let _ = client.tx.send(text);
        }
    }

    /// Sends to every connection of the user.
    pub async fn send_to_user(&self, user_id: &str, event: &ServerEvent) {
        let Some(text) = encode(event) else { return };
        for client in self.clients.read().await.values() {
            if client.user_id == user_id {
                let _ = client.tx.send(text.clone());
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
                let _ = client.tx.send(text.clone());
            }
        }
    }
}
