mod server_event;

pub use server_event::ServerEvent;

use serde::{Deserialize, Serialize};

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
    },
    /// `action` is `join` or `leave`. A join must carry `e2ee`, the call
    /// protocol the client speaks (`crate::e2ee::PROTOCOL`).
    VoiceStateUpdate {
        channel_id: String,
        action: String,
        #[serde(default)]
        e2ee: u32,
    },
    VoiceDrinkUpdate {
        channel_id: String,
        drink_count: i32,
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
    ShareServerKey {
        server_id: String,
        user_id: String,
        encrypted_key: String,
    },
    RequestServerKey {
        server_id: String,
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
    Ping,
}
