use std::collections::HashMap;
use std::sync::atomic::Ordering;

use super::{ClientId, GatewayState, Participant};
use crate::models::VoiceParticipant;

/// The voice channel a client just left.
#[derive(Debug)]
pub struct LeftVoice {
    pub channel_id: String,
    pub exit_sound_url: Option<String>,
}

/// The participants in join order.
fn to_participants(participants: &HashMap<String, Participant>) -> Vec<VoiceParticipant> {
    let mut ordered: Vec<_> = participants.iter().collect();
    ordered.sort_by_key(|(_, p)| p.joined);
    ordered
        .into_iter()
        .map(|(user_id, p)| VoiceParticipant {
            user_id: user_id.clone(),
            username: p.username.clone(),
            drink_count: p.drink_count,
        })
        .collect()
}

impl GatewayState {
    /// Every occupied voice channel with its participants.
    pub async fn voice_states(&self) -> Vec<(String, Vec<VoiceParticipant>)> {
        self.voice_participants
            .read()
            .await
            .iter()
            .map(|(channel_id, participants)| (channel_id.clone(), to_participants(participants)))
            .collect()
    }

    pub async fn voice_channel_participants(&self, channel_id: &str) -> Vec<VoiceParticipant> {
        self.voice_participants
            .read()
            .await
            .get(channel_id)
            .map(to_participants)
            .unwrap_or_default()
    }

    /// Moves the client into `channel_id`, out of any voice channel it was in.
    pub async fn voice_join(
        &self,
        client_id: ClientId,
        channel_id: &str,
        exit_sound_url: Option<String>,
    ) {
        let mut clients = self.clients.write().await;
        let mut voice = self.voice_participants.write().await;
        let Some(client) = clients.get_mut(&client_id) else {
            return;
        };

        // Joining the channel you're already in keeps your place in line.
        let mut kept = None;
        if let Some(previous) = client.voice_channel_id.take() {
            if let Some(participants) = voice.get_mut(&previous) {
                let removed = participants.remove(&client.user_id);
                if previous == channel_id {
                    kept = removed.map(|p| p.joined);
                }
                if participants.is_empty() {
                    voice.remove(&previous);
                }
            }
        }

        client.voice_channel_id = Some(channel_id.to_string());
        let joined = kept.unwrap_or_else(|| self.next_join.fetch_add(1, Ordering::Relaxed));
        voice.entry(channel_id.to_string()).or_default().insert(
            client.user_id.clone(),
            Participant {
                username: client.username.clone(),
                joined,
                drink_count: 0,
                exit_sound_url,
            },
        );
    }

    pub async fn voice_leave(&self, client_id: ClientId) -> Option<LeftVoice> {
        let mut clients = self.clients.write().await;
        let mut voice = self.voice_participants.write().await;
        let client = clients.get_mut(&client_id)?;
        let channel_id = client.voice_channel_id.take()?;

        let mut exit_sound_url = None;
        if let Some(participants) = voice.get_mut(&channel_id) {
            exit_sound_url = participants
                .remove(&client.user_id)
                .and_then(|p| p.exit_sound_url);
            if participants.is_empty() {
                voice.remove(&channel_id);
            }
        }
        Some(LeftVoice {
            channel_id,
            exit_sound_url,
        })
    }

    /// Empties a voice channel, including entries left behind by clients that
    /// disconnected without leaving.
    pub async fn clear_voice_channel(&self, channel_id: &str) {
        let mut clients = self.clients.write().await;
        let mut voice = self.voice_participants.write().await;
        voice.remove(channel_id);
        for client in clients.values_mut() {
            if client.voice_channel_id.as_deref() == Some(channel_id) {
                client.voice_channel_id = None;
            }
        }
    }

    pub async fn update_drink_count(&self, user_id: &str, channel_id: &str, drink_count: i32) {
        let mut voice = self.voice_participants.write().await;
        if let Some(participant) = voice.get_mut(channel_id).and_then(|p| p.get_mut(user_id)) {
            participant.drink_count = drink_count;
        }
    }
}
