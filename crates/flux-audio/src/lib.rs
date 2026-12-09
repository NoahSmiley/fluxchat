//! # flux-audio
//!
//! Native voice processing for Flux, modeled on how desktop voice apps such
//! as Discord split the work: the UI stays in the webview, the audio runs in
//! a native engine built on WebRTC's audio processing.
//!
//! * Signal format: 48 kHz mono `f32` in `[-1, 1]`, 10 ms frames of 480
//!   samples (WebRTC's and Opus's native framing). See [`frame`].
//! * Chain ([`engine::VoiceEngine`]): high-pass and AEC3 from the WebRTC
//!   APM, noise suppression ([`ns::NsModel`]), AGC2 from the APM, a
//!   zero-latency limiter, and Silero VAD on the result.
//! * Noise suppression: DPDFNet-2 (48 kHz), or off. It runs locally, with
//!   no network connection or paid SDK; turning it on or off mid-stream
//!   crossfades without clicks. Its weights load from a file
//!   ([`ns::DPDFNET2_WEIGHTS`]); without them it cannot be built, and the
//!   caller decides what the stream does instead.
//!
//! Everything here is independent of Tauri.

pub mod apm;
pub mod dsp;
pub mod engine;
pub mod frame;
pub mod ns;
pub mod silero;
pub mod vad;

pub use engine::{
    CaptureStats, EchoSnapshot, EngineConfig, EngineController, EngineError, EngineStats,
    KeptGain, RenderSink, StatsSnapshot, VoiceEngine,
};
pub use frame::{Frame, FrameAssembler, FRAME_SIZE, SAMPLE_RATE};
pub use ns::{NoiseSuppressor, NsError, NsModel, NsOptions};
pub use vad::VadConfig;
