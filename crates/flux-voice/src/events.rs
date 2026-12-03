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

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EchoStats {
    pub erl_db: Option<f32>,
    pub erle_db: Option<f32>,
    pub delay_ms: Option<i32>,
    pub residual_echo_likelihood: Option<f32>,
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
    /// What is played, dBFS.
    pub playback_dbfs: f32,
    pub speech_probability: f32,
    pub voice_active: bool,
    pub transmitting: bool,
    /// The model heard now, and whether a switch is crossfading.
    pub model: String,
    pub switching: bool,
    /// Why the default model was replaced, in plain words, e.g. "Using
    /// DeepFilterNet3: this computer is too slow for DPDFNet-2".
    pub noise_fallback: Option<String>,
    /// Algorithmic latency of the capture chain (AEC front end + model).
    pub capture_latency_ms: f32,
    /// Engine time per 10 ms frame on this machine: mean and recent peak.
    pub process_ms: f32,
    pub process_max_ms: f32,
    pub echo: EchoStats,
    pub aec_delay_ms: i32,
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
    /// Remote audio pulled on the output device's clock: the pulls made
    /// and the remote sources fed that way (0 while libwebrtc's own timer
    /// drives remote audio).
    pub playout_pulls: u64,
    pub pulled_sources: u32,
    /// Blocks the output limiter reduced.
    pub limiter_blocks: u64,
    /// Voice gating: the gate is open; times it opened; frames sent as
    /// pre-roll.
    pub gate_open: bool,
    pub gate_openings: u64,
    pub preroll_frames: u64,
    pub input_overflows: u64,
    pub echo_reference_dropped: u64,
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
    Stats {
        stats: Box<VoiceStats>,
    },
    Devices {
        devices: DeviceList,
        status: DeviceStatus,
    },
    /// The noise model changed (or failed to); `fallback` explains an
    /// automatic replacement of the default.
    #[serde(rename_all = "camelCase")]
    Model {
        model: String,
        error: Option<String>,
        fallback: Option<String>,
    },
    /// Frame encryption changed state for a participant's audio: for
    /// ourselves, what our sender does (`missingKey`: nothing goes out until
    /// a key is at the send index); for the others, what decrypting their
    /// microphone does (`missingKey`: no key at the index their frames carry;
    /// `decryptionFailed`: our key for that index does not match theirs).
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
