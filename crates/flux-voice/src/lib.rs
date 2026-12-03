//! # flux-voice
//!
//! The native voice client behind Flux's desktop app, split the way Discord
//! splits it: the UI stays in the webview, voice runs here.
//!
//! ```text
//! mic ─► device callback ─► ring ─► capture thread: resample to 48 kHz ─► flux-audio
//!        (HPF + AEC3, noise model, AGC2, limiter, Silero speech detector)
//!        ─► gate with 80 ms pre-roll ─► NativeAudioSource (libwebrtc APM off)
//!        ─► Opus (DTX while gated) ─► AES-GCM frame encryption (our key) ─► LiveKit SFU
//!
//! SFU ─► libwebrtc (frame decryption with the sender's key, NetEq, Opus)
//!     ─► NativeAudioStream per remote track ─► ring per source
//!     ─► playout thread: concealment and time-stretch per source, per-user gain,
//!        mix, master volume / deafen, limiter
//!        ├─► flux-audio render sink (the echo reference: exactly what is played)
//!        └─► resample 48 kHz to the device rate, with clock drift correction
//!            ─► device ring ─► device callback (copies) ─► speakers
//! ```
//!
//! The capture and playout threads run at real-time priority ([`rt`]).
//!
//! * [`client::VoiceClient`]: the API the desktop shell drives (join, leave,
//!   mute, deafen, volumes, devices, noise models, mic test, stats, events).
//! * [`audio::AudioRuntime`]: devices, the capture thread and the playout,
//!   running while a call or the mic test needs them.
//! * [`backend`]: the device seam, implemented by [`cpal_backend`] for real
//!   devices and [`sim`] for tests and the headless harness.
//! * [`e2ee`]: end-to-end frame encryption with the keys the call's MLS
//!   group hands in (docs/E2EE.md).
//! * [`stream::StreamClient`]: the native screen share publisher, hardware
//!   capture and encoding from `flux-stream` into the screen room
//!   (docs/STREAMING.md).
//!
//! Everything runs locally: no service other than the LiveKit server the
//! client is told to join, no paid SDK.

pub mod audio;
pub mod backend;
mod capture;
pub mod client;
pub mod cpal_backend;
pub mod e2ee;
pub mod events;
mod limiter;
pub mod models;
mod playout;
mod rt;
pub mod settings;
pub mod sim;
mod speaking;
pub mod stream;
mod stretch;

pub use backend::{AudioBackend, DeviceInfo, DeviceList, StreamFormat};
pub use client::{ClientConfig, JoinInfo, JoinRequest, ReceiveStats, SendStats, VoiceClient};
pub use cpal_backend::CpalBackend;
pub use e2ee::EncryptionState;
pub use events::{ConnectionState, EventSink, Participant, VoiceEvent, VoiceStats};
pub use playout::{PlayoutConfig, ReceiveJitter};
pub use settings::{SettingsPatch, VoiceSettings};
pub use stream::{
    StreamCaps, StreamClient, StreamCodec, StreamInfo, StreamMode, StreamPreset, StreamRequest,
    StreamState, StreamStats, StreamTarget,
};

/// The pipeline's sample rate (WebRTC's and Opus's native rate).
pub const RATE: u32 = flux_audio::SAMPLE_RATE;

/// Process-wide transport behaviour, set in the vendored libwebrtc glue
/// (`third_party/webrtc-sys/src/flux.cpp`). The defaults are what the app
/// runs; the headless harness switches them off to measure the difference.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TransportTuning {
    /// Loss rate the Opus encoder always plans for, so in-band FEC is in
    /// every packet from the first one (0 leaves it to loss reports).
    pub opus_loss_floor: f32,
    /// Share of its target delay NetEq refills before it stops concealing
    /// (libwebrtc's own rule: 50).
    pub neteq_resume_percent: u32,
    /// The playout pulls remote audio on the device clock instead of
    /// libwebrtc's 10 ms timer.
    pub device_clock_pull: bool,
    /// Offers ask for NACK on the microphone's Opus stream, so the server
    /// can have lost packets resent.
    pub uplink_nack: bool,
    /// NetEq's delay manager settings (libwebrtc's
    /// `WebRTC-Audio-NetEqDelayManagerConfig` format; empty keeps its own).
    pub neteq_delay_config: &'static str,
}

impl Default for TransportTuning {
    fn default() -> Self {
        Self {
            opus_loss_floor: 0.30,
            neteq_resume_percent: 100,
            device_clock_pull: true,
            uplink_nack: true,
            neteq_delay_config: "",
        }
    }
}

static DEVICE_CLOCK_PULL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Applies `tuning` to every call and runtime started afterwards.
pub fn set_transport_tuning(tuning: TransportTuning) {
    webrtc_sys::flux::set_opus_loss_floor(tuning.opus_loss_floor);
    webrtc_sys::flux::set_neteq_resume_percent(tuning.neteq_resume_percent);
    webrtc_sys::flux::set_offer_opus_nack(tuning.uplink_nack);
    webrtc_sys::flux::set_neteq_delay_config(tuning.neteq_delay_config);
    DEVICE_CLOCK_PULL.store(
        tuning.device_clock_pull,
        std::sync::atomic::Ordering::Relaxed,
    );
}

pub(crate) fn device_clock_pull() -> bool {
    DEVICE_CLOCK_PULL.load(std::sync::atomic::Ordering::Relaxed)
}

#[derive(Debug, thiserror::Error)]
pub enum VoiceError {
    #[error("{0}")]
    Audio(String),
    #[error(transparent)]
    Engine(#[from] flux_audio::EngineError),
    #[error("voice connection failed: {0}")]
    LiveKit(String),
    #[error("audio is not running")]
    NotRunning,
    #[error("end-to-end encryption: {0}")]
    E2ee(String),
    #[error("stream: {0}")]
    Stream(String),
}
