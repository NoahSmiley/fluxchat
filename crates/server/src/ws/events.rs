use serde::{Deserialize, Serialize};

use crate::models::{Attachment, Channel, DmMessage, Message, QueueItem, VoiceParticipant};

/// What a user is doing, such as the game they are playing or song they are
/// listening to.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityInfo {
    pub name: String,
    pub activity_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_art: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_ms: Option<i64>,
}

/// A playback change in a listening session, relayed to the other listeners.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackControl {
    pub session_id: String,
    /// `play`, `pause`, `seek` or `skip`.
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_ms: Option<i64>,
    #[serde(default = "crate::models::default_track_source")]
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_duration_ms: Option<i64>,
}

/// Someone to add to a call's MLS group, with their KeyPackage (docs/E2EE.md).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeAdd {
    pub user_id: String,
    pub key_package: String,
}

/// A direct message as the forwarder's app shows it (ws::handler::forward): its text, who wrote it,
/// where and when. Nothing here is checked; the forward says it is the forwarder's word.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardSnapshot {
    pub author_name: String,
    /// The channel it was first written in, if it is a forward of a channel message.
    #[serde(default)]
    pub place: Option<String>,
    pub content: String,
    pub created_at: String,
}

/// Events sent by clients over the gateway.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ClientEvent {
    SendMessage {
        channel_id: String,
        content: String,
        #[serde(default)]
        attachment_ids: Vec<String>,
        /// A poll (crate::polls): the message's content is then its question.
        #[serde(default)]
        poll: Option<crate::polls::NewPoll>,
        /// Names the send so it can be repeated safely (crate::sending): 1 to 64 of
        /// `[A-Za-z0-9_-]`. Anything else is ignored, as if absent.
        #[serde(default, deserialize_with = "crate::sending::lenient_nonce")]
        nonce: Option<String>,
    },
    EditMessage {
        message_id: String,
        content: String,
    },
    DeleteMessage {
        message_id: String,
    },
    /// The author removes a message's link embeds, for everyone.
    SuppressEmbeds {
        message_id: String,
    },
    TypingStart {
        channel_id: String,
    },
    TypingStop {
        channel_id: String,
    },
    JoinChannel {
        channel_id: String,
    },
    LeaveChannel {
        channel_id: String,
    },
    AddReaction {
        message_id: String,
        emoji: String,
    },
    RemoveReaction {
        message_id: String,
        emoji: String,
    },
    /// The user has read a text channel or DM up to this message (crate::read_states).
    Ack {
        channel_id: String,
        message_id: String,
    },
    JoinDm {
        dm_channel_id: String,
    },
    LeaveDm {
        dm_channel_id: String,
    },
    SendDm {
        dm_channel_id: String,
        ciphertext: String,
        mls_epoch: i64,
        /// The id the app chose: a message's encryption names it (docs/E2EE.md, "Messages"), so
        /// it is stored under that id. Apps from before choose none.
        #[serde(default)]
        id: Option<String>,
    },
    /// `action` is `join` or `leave`. A join must carry `e2ee`, the call
    /// protocol the client speaks (`crate::e2ee::PROTOCOL`). `resume` on a join
    /// takes over the user's own seat in the channel, with its MLS leaf, after
    /// their connection dropped (ws::gateway::voice).
    VoiceStateUpdate {
        channel_id: String,
        action: String,
        #[serde(default)]
        e2ee: u32,
        #[serde(default)]
        resume: bool,
    },
    PlaySound {
        channel_id: String,
        sound_id: String,
    },
    RoomKnock {
        channel_id: String,
    },
    SpotifyPlaybackControl(PlaybackControl),
    UpdateActivity {
        activity: Option<ActivityInfo>,
    },
    UpdateStatus {
        status: String,
    },
    /// The calls' MLS messages (docs/E2EE.md). Binary values are base64 and
    /// opaque to the server.
    E2eeKeyPackage {
        channel_id: String,
        key_package: String,
    },
    /// `epoch` is the epoch the commit was made in.
    E2eeCommit {
        channel_id: String,
        epoch: u64,
        commit: String,
        welcome: Option<String>,
    },
    E2eeReady {
        channel_id: String,
        epoch: u64,
    },
    E2eeReset {
        channel_id: String,
        key_package: String,
    },
    /// Linking a computer to the account (docs/E2EE.md, "Linking a computer"): `payload` goes
    /// to the user's own connection `to`, or to all their other connections without `to`.
    /// It is opaque to the server.
    DmLink {
        to: Option<u64>,
        payload: serde_json::Value,
    },
    // Pins: admins pin and unpin channel messages.
    PinMessage {
        message_id: String,
    },
    UnpinMessage {
        message_id: String,
    },
    // Forwarding: a channel message into `channel_id`, a text channel of the same server; or a
    // direct message, with the `snapshot` of it the forwarder's app gives (the server can't read it).
    ForwardMessage {
        message_id: String,
        channel_id: String,
        #[serde(default)]
        snapshot: Option<ForwardSnapshot>,
    },
    // Polls (crate::polls).
    /// `answers` are indexes into the poll's answers and replace the voter's earlier ones; none
    /// takes the vote back.
    PollVote {
        message_id: String,
        #[serde(default)]
        answers: Vec<usize>,
    },
    /// The poll's author or an admin ends it before its time.
    PollEnd {
        message_id: String,
    },
    Ping,
}

/// Events the server pushes to clients over the gateway.
#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ServerEvent {
    Message {
        /// Boxed: a message (with its pin, forward and poll) is several times larger than any
        /// other event, which every event would otherwise be sized for.
        message: Box<Message>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Attachment>,
        /// The nonce the send carried, if it had one (crate::sending).
        #[serde(skip_serializing_if = "Option::is_none")]
        nonce: Option<String>,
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
    /// The user's read point in a text channel or DM moved (crate::read_states), to all of their
    /// connections.
    ReadState {
        channel_id: String,
        last_read_at: String,
        last_read_message_id: String,
    },
    /// The user saved their notification settings on another device (crate::notification_settings).
    NotificationSettings {
        settings: crate::notification_settings::NotificationSettings,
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
        /// The new avatar's URL (crate::profile_images); `Some(None)` clears the avatar.
        #[serde(skip_serializing_if = "Option::is_none")]
        image: Option<Option<String>>,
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
        /// Old threads are cleaned up automatically.
        thread_cleanup: bool,
    },
    MemberJoined {
        server_id: String,
        user_id: String,
        username: String,
        image: Option<String>,
        role: String,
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
        inviter_username: String,
        server_id: String,
    },
    RoomForceMove {
        target_channel_id: String,
        target_channel_name: String,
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
    /// The user's current DM key changed (docs/E2EE.md, "Direct messages"), to everyone with
    /// a DM with them.
    DmKeyChanged {
        user_id: String,
    },
    /// A new version of the user's own DM key backup, to all their connections.
    DmKeyBackupChanged {
        version: i64,
    },
    /// The other person in the DM re-shared earlier conversation keys.
    DmKeyShare {
        dm_channel_id: String,
    },
    /// A linking message from another connection of the same user, as it was sent.
    DmLink {
        from: u64,
        payload: serde_json::Value,
    },
    // Pins: a message was pinned, or unpinned (`pinned_at` and `pinned_by` null).
    MessagePin {
        message_id: String,
        channel_id: String,
        pinned_at: Option<String>,
        pinned_by: Option<String>,
    },
    // Polls (crate::polls).
    /// How many people have voted in a poll, to everyone in its channel. With `voted: false`,
    /// only to the connections of someone who took their vote back: its results go from there.
    PollUpdate {
        message_id: String,
        channel_id: String,
        voter_count: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        voted: Option<bool>,
    },
    /// Each answer's votes, in the answers' order: to the poll's voters after every vote, and to
    /// everyone in its channel when it ends.
    PollResults {
        message_id: String,
        channel_id: String,
        voter_count: usize,
        results: Vec<crate::polls::Tally>,
        ended: bool,
    },
    // Stickers: the server's set changed (an upload, a rename or a delete); its members' apps
    // load it again.
    StickersChanged {
        server_id: String,
    },
    // Threads (crate::threads).
    /// A thread was started, to the server's members.
    ThreadCreated {
        thread: crate::threads::Thread,
    },
    /// A thread's name, count, last message time, starter or archived state changed: to the
    /// server's members, or for a new message (its count and time) to the parent channel's
    /// subscribers, who show it under the starter message.
    ThreadUpdate {
        thread: crate::threads::Thread,
    },
    /// An admin deleted a thread, to the server's members.
    ThreadDeleted {
        thread_id: String,
        parent_channel_id: String,
        server_id: String,
        starter_message_id: Option<String>,
    },
    /// What the connection asked for was refused. A refused send carries its nonce, if it had one.
    Error {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        nonce: Option<String>,
    },
}

impl ServerEvent {
    /// An error that answers no send.
    pub fn error(message: impl Into<String>) -> Self {
        Self::Error {
            message: message.into(),
            nonce: None,
        }
    }
}
