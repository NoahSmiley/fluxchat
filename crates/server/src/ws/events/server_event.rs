use serde::Serialize;

use super::{ActivityInfo, E2eeAdd, PlaybackControl};
use crate::models::{Attachment, Channel, DmMessage, Message, QueueItem, VoiceParticipant};

/// Events the server pushes to clients over the gateway.
#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ServerEvent {
    Message {
        message: Message,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
    },
    MessageEdit {
        message_id: String,
        content: String,
        edited_at: String,
    },
    MessageDelete {
        message_id: String,
        channel_id: String,
    },
    /// A message's link embeds are ready, changed after an edit, or were
    /// removed by the author (`suppress_embeds`).
    MessageEmbeds {
        message_id: String,
        channel_id: String,
        embeds: Vec<crate::embeds::Embed>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        suppress_embeds: bool,
    },
    Typing {
        channel_id: String,
        user_id: String,
        active: bool,
    },
    ReactionAdd {
        message_id: String,
        user_id: String,
        emoji: String,
    },
    ReactionRemove {
        message_id: String,
        user_id: String,
        emoji: String,
    },
    DmMessage {
        message: DmMessage,
    },
    /// Other users see an `invisible` user as `offline`.
    Presence {
        user_id: String,
        status: String,
    },
    ActivityUpdate {
        user_id: String,
        activity: Option<ActivityInfo>,
    },
    ProfileUpdate {
        user_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        /// `Some(None)` clears the avatar.
        #[serde(skip_serializing_if = "Option::is_none")]
        image: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ring_style: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ring_spin: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ring_pattern_seed: Option<Option<i64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        banner_css: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        banner_pattern_seed: Option<Option<i64>>,
    },
    VoiceState {
        channel_id: String,
        participants: Vec<VoiceParticipant>,
    },
    /// Lets clients play the user's join or leave sound.
    VoiceJoinLeave {
        channel_id: String,
        user_id: String,
        username: String,
        action: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        sound_url: Option<String>,
    },
    SoundboardPlay {
        channel_id: String,
        sound_id: String,
        audio_attachment_id: String,
        audio_filename: String,
        volume: f64,
        username: String,
    },
    ServerUpdated {
        server_id: String,
        name: String,
    },
    MemberJoined {
        server_id: String,
        user_id: String,
        username: String,
        image: Option<String>,
        role: String,
        ring_style: String,
        ring_spin: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        ring_pattern_seed: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        banner_css: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        banner_pattern_seed: Option<i64>,
    },
    MemberLeft {
        server_id: String,
        user_id: String,
    },
    MemberRoleUpdated {
        server_id: String,
        user_id: String,
        role: String,
    },
    ChannelUpdate {
        channel_id: String,
        /// Only present when the name changed.
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        bitrate: Option<i64>,
    },
    /// Sent for every new channel, not only rooms.
    RoomCreated {
        channel: Channel,
    },
    /// Sent for every deleted channel, not only rooms.
    RoomDeleted {
        channel_id: String,
        server_id: String,
    },
    /// A room's runner left and it passed to whoever has been in it longest.
    RoomCreatorChanged {
        channel_id: String,
        server_id: String,
        creator_id: String,
        creator_username: String,
    },
    RoomLockToggled {
        channel_id: String,
        server_id: String,
        is_locked: bool,
    },
    RoomKnock {
        channel_id: String,
        user_id: String,
        username: String,
    },
    RoomKnockAccepted {
        channel_id: String,
    },
    RoomInvite {
        channel_id: String,
        channel_name: String,
        inviter_id: String,
        inviter_username: String,
        server_id: String,
    },
    RoomForceMove {
        target_channel_id: String,
        target_channel_name: String,
    },
    ServerKeyShared {
        server_id: String,
        encrypted_key: String,
        sender_id: String,
    },
    ServerKeyRequested {
        server_id: String,
        user_id: String,
    },
    SpotifyQueueUpdate {
        session_id: String,
        voice_channel_id: String,
        queue_item: QueueItem,
    },
    SpotifyQueueRemove {
        session_id: String,
        voice_channel_id: String,
        item_id: String,
    },
    SpotifyPlaybackSync {
        voice_channel_id: String,
        #[serde(flatten)]
        playback: PlaybackControl,
    },
    SpotifySessionEnded {
        session_id: String,
        voice_channel_id: String,
    },
    /// The calls' MLS messages (docs/E2EE.md), sent only to the voice
    /// connection in `channel_id`. The first person in creates the group
    /// (epoch 0) alone.
    E2eeCreate {
        channel_id: String,
    },
    /// To every member at `epoch`: the changes to commit.
    E2eeProposals {
        channel_id: String,
        epoch: u64,
        add: Vec<E2eeAdd>,
        remove: Vec<String>,
    },
    /// The winning commit, to the members of the old epoch who stay; `epoch`
    /// is the new epoch.
    E2eeCommit {
        channel_id: String,
        epoch: u64,
        commit: String,
    },
    /// To each member the commit added; `epoch` is the new epoch.
    E2eeWelcome {
        channel_id: String,
        epoch: u64,
        welcome: String,
    },
    /// To every member of `epoch`: start sending with its key.
    E2eeExecute {
        channel_id: String,
        epoch: u64,
    },
    Error {
        message: String,
    },
}
