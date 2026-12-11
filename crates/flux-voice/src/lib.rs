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
//!   mute, deafen, volumes, devices, noise suppression, mic test, stats,
//!   events).
//! * [`audio::AudioRuntime`]: devices, the capture thread and the playout,
//!   running while a call or the mic test needs them.
//! * [`backend`]: the device seam, implemented by [`cpal_backend`] for real
//!   devices (and by `sim` for the tests).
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
mod cue;
pub mod e2ee;
pub mod events;
mod playout;
mod rt;
pub mod settings;
#[cfg(test)]
mod sim;
mod speaking;
pub mod stream;
mod stretch;

pub use backend::{AudioBackend, DeviceInfo, DeviceList, StreamFormat};
pub use client::{ClientConfig, HoldKey, HoldSource, JoinInfo, JoinRequest, VoiceClient};
pub use cpal_backend::CpalBackend;
pub use e2ee::{E2eeGroup, EncryptionState};
pub use events::{ConnectionState, EventSink, NoiseOff, Participant, VoiceEvent, VoiceStats};
pub use settings::{InputMode, SettingsPatch, VoiceSettings};
pub use stream::{
    StreamCaps, StreamClient, StreamCodec, StreamInfo, StreamMode, StreamPreset, StreamRequest,
    StreamState, StreamStats, StreamTarget,
};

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
    #[error("end-to-end encryption: {0}")]
    E2ee(String),
    #[error("stream: {0}")]
    Stream(String),
}
