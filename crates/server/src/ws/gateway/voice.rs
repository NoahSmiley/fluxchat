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

/// What a voice join did.
#[derive(Debug)]
pub struct VoiceJoined {
    /// The voice channels the user is out of now, each to be announced as a leave: the one this
    /// connection was in, and a seat of theirs held elsewhere after a drop.
    pub left: Vec<LeftVoice>,
    /// Whether everyone hears of the join. Not when it takes over the user's own seat in the
    /// channel after a drop (with or without `resume`), nor when it resumes one.
    pub announce: bool,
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
            server_muted: p.moderation.muted,
            server_deafened: p.moderation.deafened,
        })
        .collect()
}

impl GatewayState {
    /// Marks `user_id`'s server mute and deafen in `channel_id`'s call; false when they aren't in
    /// it. Set as they join (from their membership) and when a moderator changes it.
    pub async fn set_voice_moderation(
        &self,
        channel_id: &str,
        user_id: &str,
        moderation: crate::voice_moderation::Moderation,
    ) -> bool {
        let mut voice = self.voice_participants.write().await;
        match voice.get_mut(channel_id).and_then(|p| p.get_mut(user_id)) {
            Some(participant) => {
                participant.moderation = moderation;
                true
            }
            None => false,
        }
    }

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

    /// The connection `user_id` is in `channel_id` with, and their name there.
    pub async fn voice_connection(
        &self,
        channel_id: &str,
        user_id: &str,
    ) -> Option<(ClientId, String)> {
        let voice = self.voice_participants.read().await;
        let participant = voice.get(channel_id)?.get(user_id)?;
        Some((participant.client_id, participant.username.clone()))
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
        let joined = self
            .join_voice(client_id, channel_id, exit_sound_url, false)
            .await?;
        joined.left.into_iter().next()
    }

    /// [`Self::voice_join`], and what a phone needs after its connection dropped (S10). A join
    /// that takes over the user's own seat in the channel, held after a drop or still held by
    /// another connection of theirs, keeps their place in line. With `resume` it also keeps their
    /// MLS leaf: the relay's messages go to this connection from now on, and nothing re-keys or
    /// is announced. Without it, the old leaf is removed and a new key package added, as for any
    /// takeover, but a held seat's takeover is not announced either. A seat of theirs held in
    /// another channel is given up.
    pub async fn join_voice(
        &self,
        client_id: ClientId,
        channel_id: &str,
        exit_sound_url: Option<String>,
        resume: bool,
    ) -> Option<VoiceJoined> {
        let (user_id, outbox, left, taken_over) = {
            let mut clients = self.clients.write().await;
            let mut voice = self.voice_participants.write().await;
            let client = clients.get_mut(&client_id)?;
            let user_id = client.user_id.clone();
            let username = client.username.clone();
            let outbox = client.outbox.clone();
            let previous = client.voice_channel_id.replace(channel_id.to_string());

            let mut joined = None;
            // Each with the connection that held it, for the relay.
            let mut left = Vec::new();
            if let Some(previous) = previous {
                let taken = take_participant(&mut voice, &previous, &user_id, client_id);
                if previous == channel_id {
                    joined = taken.map(|p| p.joined);
                } else {
                    let exit_sound_url = taken.and_then(|p| p.exit_sound_url);
                    let left_voice = LeftVoice {
                        channel_id: previous,
                        exit_sound_url,
                    };
                    left.push((left_voice, client_id));
                }
            }
            let held_elsewhere: Vec<(String, ClientId)> = voice
                .iter()
                .filter(|(other_channel, _)| other_channel.as_str() != channel_id)
                .filter_map(|(other_channel, participants)| {
                    let participant = participants.get(&user_id).filter(|p| p.held)?;
                    Some((other_channel.clone(), participant.client_id))
                })
                .collect();
            for (held_channel, held_client) in held_elsewhere {
                let taken = take_participant(&mut voice, &held_channel, &user_id, held_client);
                let left_voice = LeftVoice {
                    channel_id: held_channel,
                    exit_sound_url: taken.and_then(|p| p.exit_sound_url),
                };
                left.push((left_voice, held_client));
            }

            let participants = voice.entry(channel_id.to_string()).or_default();
            let mut taken_over = None;
            let mut moderation = Default::default();
            if let Some(other) = participants.remove(&user_id) {
                joined = joined.or(Some(other.joined));
                moderation = other.moderation;
                if let Some(other_client) = clients.get_mut(&other.client_id) {
                    if other_client.voice_channel_id.as_deref() == Some(channel_id) {
                        other_client.voice_channel_id = None;
                    }
                }
                taken_over = Some((other.client_id, other.held));
            }
            participants.insert(
                user_id.clone(),
                Participant {
                    client_id,
                    username,
                    joined: joined
                        .unwrap_or_else(|| self.next_join.fetch_add(1, Ordering::Relaxed)),
                    exit_sound_url,
                    held: false,
                    moderation,
                },
            );
            (user_id, outbox, left, taken_over)
        };

        for (left, from) in &left {
            self.e2ee.voice_left(&left.channel_id, &user_id, *from);
        }
        let resumed = match taken_over {
            Some((from, _)) if resume => {
                self.e2ee
                    .voice_resumed(channel_id, &user_id, from, client_id, outbox.clone())
            }
            _ => false,
        };
        if !resumed {
            self.e2ee
                .voice_joined(channel_id, &user_id, client_id, outbox);
        }
        Some(VoiceJoined {
            left: left.into_iter().map(|(left, _)| left).collect(),
            announce: match taken_over {
                Some((_, held)) => !held && !resume,
                None => true,
            },
        })
    }

    /// The connection dropped while in a call (S10): its seat, place in line and MLS leaf are
    /// held, and nobody hears of it, until [`Self::release_hold`] or a join takes the seat over.
    /// Returns the call's channel, if it was in one.
    pub async fn hold_voice(&self, client_id: ClientId) -> Option<String> {
        let (user_id, channel_id) = {
            let mut clients = self.clients.write().await;
            let mut voice = self.voice_participants.write().await;
            let client = clients.get_mut(&client_id)?;
            let channel_id = client.voice_channel_id.clone()?;
            let participant = voice.get_mut(&channel_id)?.get_mut(&client.user_id)?;
            if participant.client_id != client_id {
                return None;
            }
            participant.held = true;
            client.voice_channel_id = None;
            (client.user_id.clone(), channel_id)
        };
        self.e2ee.voice_held(&channel_id, &user_id, client_id);
        Some(channel_id)
    }

    /// Ends a seat held since `client_id` dropped, if it still is: the user leaves the call.
    pub async fn release_hold(
        &self,
        channel_id: &str,
        user_id: &str,
        client_id: ClientId,
    ) -> Option<LeftVoice> {
        let left = {
            let mut voice = self.voice_participants.write().await;
            let participant = voice.get(channel_id)?.get(user_id)?;
            if !participant.held || participant.client_id != client_id {
                return None;
            }
            let taken = take_participant(&mut voice, channel_id, user_id, client_id)?;
            LeftVoice {
                channel_id: channel_id.to_string(),
                exit_sound_url: taken.exit_sound_url,
            }
        };
        self.e2ee.voice_left(channel_id, user_id, client_id);
        Some(left)
    }

    /// The dropped connection whose seat in `channel_id` the user's is, if it is held.
    pub async fn held_seat(&self, channel_id: &str, user_id: &str) -> Option<ClientId> {
        let voice = self.voice_participants.read().await;
        let participant = voice.get(channel_id)?.get(user_id)?;
        participant.held.then_some(participant.client_id)
    }

    /// Takes the user out of the call in `channel_id` at once, whether their connection is there
    /// or their seat held after a drop.
    pub async fn take_out_of_voice(&self, channel_id: &str, user_id: &str) -> Option<LeftVoice> {
        let (client_id, _) = self.voice_connection(channel_id, user_id).await?;
        match self.voice_leave(client_id).await {
            Some(left) => Some(left),
            None => self.release_hold(channel_id, user_id, client_id).await,
        }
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
}
