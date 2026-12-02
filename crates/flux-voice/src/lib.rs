//! # flux-voice
//!
//! The native voice client behind Flux's desktop app, split the way Discord
//! splits it: the UI stays in the webview, voice runs here.
//!
//! ```text
//! mic ─► device callback ─► ring ─► capture thread: resample to 48 kHz ─► flux-audio
//!        (HPF + AEC3, noise model, AGC2, limiter, speech detector)
//!        ─► NativeAudioSource (libwebrtc APM off) ─► Opus ─► LiveKit SFU
//!
//! SFU ─► libwebrtc (NetEq, Opus) ─► NativeAudioStream per remote track ─► ring per source
//!     ─► device callback: per-user gain, mix, master volume / deafen, limiter
//!        ├─► flux-audio render sink (the echo reference: exactly what is played)
//!        └─► resample 48 kHz to the device rate, with clock drift correction ─► speakers
//! ```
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
pub mod models;
mod playout;
mod rt;
pub mod settings;
pub mod sim;
mod speaking;

pub use backend::{AudioBackend, DeviceInfo, DeviceList, StreamFormat};
pub use client::{ClientConfig, JoinInfo, JoinRequest, ReceiveStats, VoiceClient};
pub use cpal_backend::CpalBackend;
pub use events::{ConnectionState, EventSink, Participant, VoiceEvent, VoiceStats};
pub use playout::PlayoutConfig;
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
