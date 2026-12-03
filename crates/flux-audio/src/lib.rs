//! # flux-audio
//!
//! Native voice processing for Flux, modeled on how desktop voice apps such
//! as Discord split the work: the UI stays in the webview, the audio runs in
//! a native engine built on WebRTC's audio processing.
//!
//! * Signal format: 48 kHz mono `f32` in `[-1, 1]`, 10 ms frames of 480
//!   samples (WebRTC's and Opus's native framing). See [`frame`].
//! * Chain ([`engine::VoiceEngine`]): high-pass and AEC3 from the WebRTC
//!   APM, a runtime-swappable noise suppressor ([`ns::NsModel`]), AGC2
//!   from the APM, a zero-latency limiter, and Silero VAD on the result.
//! * Models: Off, WebRTC NS, RNNoise, DeepFilterNet3, DPDFNet-2/8 (48 kHz),
//!   FastEnhancer-M (48 kHz int8). All run locally; none needs a network
//!   connection or a paid SDK. Switching crossfades without clicks. The
//!   default is DPDFNet-2 ([`engine::default_model`]), falling back to
//!   DeepFilterNet3 when its weights file is missing.
//!
//! Everything here is independent of Tauri so the same crate can back the
//! desktop shell, the `flux-audio-bench` tool and mobile builds.

pub mod analysis;
#[cfg(feature = "webrtc-apm")]
pub mod apm;
#[cfg(feature = "dnsmos")]
pub mod dnsmos;
pub mod dsp;
pub mod engine;
pub mod frame;
pub mod ns;
#[cfg(feature = "silero")]
pub mod silero;
pub mod synth;
pub mod vad;
pub mod wav;

pub use engine::{
    CaptureStats, EchoSnapshot, EngineConfig, EngineController, EngineError, EngineStats,
    RenderSink, StatsSnapshot, VoiceEngine,
};
pub use frame::{Frame, FrameAssembler, FRAME_SIZE, SAMPLE_RATE};
pub use ns::{ModelInfo, NoiseSuppressor, NsError, NsModel, NsOptions};
pub use vad::VadConfig;
