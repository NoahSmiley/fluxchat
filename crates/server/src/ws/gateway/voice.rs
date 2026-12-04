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

/// Takes the user's place in the channel if `client_id` holds it (another of
/// their connections may), dropping the channel once empty.
pub(super) fn take_participant(
    voice: &mut HashMap<String, HashMap<String, Participant>>,
    channel_id: &str,
    user_id: &str,
    client_id: ClientId,
) -> Option<Participant> {
    let participants = voice.get_mut(channel_id)?;
    if participants.get(user_id)?.client_id != client_id {
        return None;
    }
    let taken = participants.remove(user_id);
    if participants.is_empty() {
        voice.remove(channel_id);
    }
    taken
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

    /// The connection `user_id` is in `channel_id` with.
    pub async fn voice_connection(&self, channel_id: &str, user_id: &str) -> Option<ClientId> {
        self.voice_participants
            .read()
            .await
            .get(channel_id)?
            .get(user_id)
            .map(|p| p.client_id)
    }

    /// Puts the client in `channel_id`, out of any voice channel it was in,
    /// and returns that one if it was another. Joining the channel you're
    /// already in keeps your place in line, and so does joining it from
    /// another window or device: that connection hands its place over.
    pub async fn voice_join(
        &self,
        client_id: ClientId,
        channel_id: &str,
        exit_sound_url: Option<String>,
    ) -> Option<LeftVoice> {
        let (user_id, tx, left) = {
            let mut clients = self.clients.write().await;
            let mut voice = self.voice_participants.write().await;
            let client = clients.get_mut(&client_id)?;
            let user_id = client.user_id.clone();
            let username = client.username.clone();
            let tx = client.tx.clone();
            let previous = client.voice_channel_id.replace(channel_id.to_string());

            let mut joined = None;
            let mut left = None;
            if let Some(previous) = previous {
                let taken = take_participant(&mut voice, &previous, &user_id, client_id);
                if previous == channel_id {
                    joined = taken.map(|p| p.joined);
                } else {
                    left = Some(LeftVoice {
                        channel_id: previous,
                        exit_sound_url: taken.and_then(|p| p.exit_sound_url),
                    });
                }
            }

            let participants = voice.entry(channel_id.to_string()).or_default();
            if let Some(other) = participants.remove(&user_id) {
                joined = joined.or(Some(other.joined));
                if let Some(other_client) = clients.get_mut(&other.client_id) {
                    if other_client.voice_channel_id.as_deref() == Some(channel_id) {
                        other_client.voice_channel_id = None;
                    }
                }
            }
            participants.insert(
                user_id.clone(),
                Participant {
                    client_id,
                    username,
                    joined: joined
                        .unwrap_or_else(|| self.next_join.fetch_add(1, Ordering::Relaxed)),
                    drink_count: 0,
                    exit_sound_url,
                },
            );
            (user_id, tx, left)
        };

        if let Some(left) = &left {
            self.e2ee.voice_left(&left.channel_id, &user_id, client_id);
        }
        self.e2ee.voice_joined(channel_id, &user_id, client_id, tx);
        left
    }

    pub async fn voice_leave(&self, client_id: ClientId) -> Option<LeftVoice> {
        let (user_id, left) = {
            let mut clients = self.clients.write().await;
            let mut voice = self.voice_participants.write().await;
            let client = clients.get_mut(&client_id)?;
            let channel_id = client.voice_channel_id.take()?;
            let exit_sound_url =
                take_participant(&mut voice, &channel_id, &client.user_id, client_id)
                    .and_then(|p| p.exit_sound_url);
            (
                client.user_id.clone(),
                LeftVoice {
                    channel_id,
                    exit_sound_url,
                },
            )
        };
        self.e2ee.voice_left(&left.channel_id, &user_id, client_id);
        Some(left)
    }

    /// Empties a voice channel, including entries left behind by clients that
    /// disconnected without leaving.
    pub async fn clear_voice_channel(&self, channel_id: &str) {
        {
            let mut clients = self.clients.write().await;
            let mut voice = self.voice_participants.write().await;
            voice.remove(channel_id);
            for client in clients.values_mut() {
                if client.voice_channel_id.as_deref() == Some(channel_id) {
                    client.voice_channel_id = None;
                }
            }
        }
        self.e2ee.channel_cleared(channel_id);
    }

    /// A user renamed themselves: their connections and their place in a call take the new name,
    /// so voice lists sent from now on carry it (each connection keeps the name it signed in
    /// with otherwise, until it reconnects).
    pub async fn rename_user(&self, user_id: &str, username: &str) {
        {
            let mut clients = self.clients.write().await;
            for client in clients.values_mut().filter(|c| c.user_id == user_id) {
                client.username = username.to_string();
            }
        }
        let mut voice = self.voice_participants.write().await;
        for participant in voice.values_mut().filter_map(|p| p.get_mut(user_id)) {
            participant.username = username.to_string();
        }
    }

    pub async fn update_drink_count(&self, user_id: &str, channel_id: &str, drink_count: i32) {
        let mut voice = self.voice_participants.write().await;
        if let Some(participant) = voice.get_mut(channel_id).and_then(|p| p.get_mut(user_id)) {
            participant.drink_count = drink_count;
        }
    }
}
