//! What the native client reports to the UI. Serialized as JSON with a
//! `type` tag; the desktop shell forwards each event to the webview.

use std::sync::Arc;

use serde::Serialize;

use crate::audio::DeviceStatus;
use crate::backend::DeviceList;
use crate::e2ee::EncryptionState;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    Connecting,
    Connected,
    Reconnecting,
    Disconnected,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Participant {
    pub identity: String,
    pub name: String,
    pub is_local: bool,
    pub muted: bool,
    pub deafened: bool,
}

/// Why noise suppression is off although the settings have it on. Calls
/// and the mic test go on without it, for the rest of the session or until
/// the user turns it off and on again. Nothing else turns it off: only the
/// user's own switch does, however slowly it runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoiseOff {
    /// DPDFNet-2 could not load: its weights file is missing or damaged.
    Unavailable,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoStats {
    pub erle_db: Option<f32>,
    pub delay_ms: Option<i32>,
}

/// A snapshot of the whole pipeline.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStats {
    pub running: bool,
    pub mic_test: bool,
    pub connection: Option<ConnectionState>,
    /// Microphone level before and after processing, dBFS.
    pub input_dbfs: f32,
    pub processed_dbfs: f32,
    pub speech_probability: f32,
    /// The noise model heard now ("dpdfnet2" or "off"), and whether a
    /// switch is crossfading.
    pub model: String,
    pub switching: bool,
    /// Why noise suppression is off although the settings have it on.
    pub noise_off: Option<NoiseOff>,
    /// Algorithmic latency of the capture chain (AEC front end + model).
    pub capture_latency_ms: f32,
    /// Engine time per 10 ms frame on this machine: mean and recent peak.
    pub process_ms: f32,
    pub process_max_ms: f32,
    pub echo: EchoStats,
    pub input_latency_ms: f32,
    pub output_latency_ms: f32,
    /// Remote audio buffered before playback, and the clock drift the
    /// playout corrects.
    pub playout_buffer_ms: f32,
    /// The buffer's adaptive target (it follows the jitter seen).
    pub playout_target_ms: f32,
    pub drift_ppm: i32,
    /// Times a remote source ran dry, and the audio concealed meanwhile.
    pub playout_underruns: u64,
    pub playout_concealed_ms: f32,
    /// Audio removed and inserted by time-stretching.
    pub playout_trimmed_ms: f32,
    pub playout_inserted_ms: f32,
    /// How far ahead of each device callback the mix is rendered.
    pub playout_lead_ms: f32,
    /// Callbacks that found nothing rendered (not concealed).
    pub device_underruns: u64,
    /// Blocks the output limiter reduced.
    pub limiter_blocks: u64,
    /// Voice gating: the gate is open, and the times it opened.
    pub gate_open: bool,
    pub gate_openings: u64,
    /// The microphone is sent: unmuted, undeafened, not muted or deafened by
    /// the server and, under push to talk, the key held.
    pub transmitting: bool,
    pub input_overflows: u64,
    pub frames_sent: u64,
    pub send_failures: u64,
    pub remote_tracks: u32,
    pub devices: DeviceStatus,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum VoiceEvent {
    #[serde(rename_all = "camelCase")]
    Connection {
        state: ConnectionState,
        error: Option<String>,
    },
    Participants {
        participants: Vec<Participant>,
    },
    Speaking {
        identities: Vec<String>,
    },
    /// Whether the microphone is sent, and whether the server took that away
    /// (a moderator muted or deafened us), each time any of it changes and
    /// once a call starts.
    #[serde(rename_all = "camelCase")]
    Mic {
        transmitting: bool,
        server_muted: bool,
        server_deafened: bool,
    },
    Stats {
        stats: Box<VoiceStats>,
    },
    Devices {
        devices: DeviceList,
        status: Box<DeviceStatus>,
    },
    /// Noise suppression is off although the settings have it on (`off`
    /// says why), or no longer is (`None`).
    Noise {
        off: Option<NoiseOff>,
    },
    /// Frame encryption changed state for a participant's audio: for
    /// ourselves, what our sender does (`missingKey`: nothing goes out until
    /// a key is at the send index); for the others, what decrypting their
    /// microphone does (`missingKey`: no key at the index their frames carry;
    /// `decryptionFailed`: our key for that index does not match theirs),
    /// a failure only once their frames have kept failing with their
    /// microphone live (`e2ee::UNREADABLE_AFTER`; going quiet is never one),
    /// and `new` again when their microphone is muted or goes after a
    /// problem was shown.
    #[serde(rename_all = "camelCase")]
    Encryption {
        identity: String,
        is_local: bool,
        state: EncryptionState,
    },
    /// The native stream (screen share publisher, `crate::stream`) changed state; `error`
    /// says why it stopped or what it fell back to.
    #[serde(rename_all = "camelCase")]
    StreamState {
        state: crate::stream::StreamState,
        error: Option<String>,
    },
    /// The stream's pipeline once a second while it runs.
    StreamStats {
        stats: Box<crate::stream::StreamStats>,
    },
    /// Frame encryption of the stream's own tracks (video, audio): what its sender does
    /// (`missingKey`: nothing goes out until a key is at the stream's send index;
    /// `unencrypted`: the server would not take an encrypted track, so nothing is sent).
    #[serde(rename_all = "camelCase")]
    StreamEncryption {
        identity: String,
        state: EncryptionState,
    },
}

pub type EventSink = Arc<dyn Fn(VoiceEvent) + Send + Sync>;
