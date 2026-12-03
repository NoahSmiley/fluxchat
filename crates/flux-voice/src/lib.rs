//! # flux-voice
//!
//! The native voice client behind Flux's desktop app, split the way Discord
//! splits it: the UI stays in the webview, voice runs here.
//!
//! ```text
//! mic ─► device callback ─► ring ─► capture thread: resample to 48 kHz ─► flux-audio
//!        (HPF + AEC3, noise model, AGC2, limiter, Silero speech detector)
//!        ─► gate with 80 ms pre-roll ─► NativeAudioSource (libwebrtc APM off)
//!        ─► Opus (DTX while gated) ─► LiveKit SFU
//!
//! SFU ─► libwebrtc (NetEq, Opus) ─► NativeAudioStream per remote track ─► ring per source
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
//!
//! Everything runs locally: no service other than the LiveKit server the
//! client is told to join, no paid SDK.

pub mod audio;
pub mod backend;
mod capture;
pub mod client;
pub mod cpal_backend;
pub mod events;
mod limiter;
pub mod models;
mod playout;
mod rt;
pub mod settings;
pub mod sim;
mod speaking;
mod stretch;

pub use backend::{AudioBackend, DeviceInfo, DeviceList, StreamFormat};
pub use client::{ClientConfig, JoinInfo, JoinRequest, ReceiveStats, SendStats, VoiceClient};
pub use cpal_backend::CpalBackend;
pub use events::{ConnectionState, EventSink, Participant, VoiceEvent, VoiceStats};
pub use playout::{PlayoutConfig, ReceiveJitter};
pub use settings::{SettingsPatch, VoiceSettings};

/// The pipeline's sample rate (WebRTC's and Opus's native rate).
pub const RATE: u32 = flux_audio::SAMPLE_RATE;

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
}
