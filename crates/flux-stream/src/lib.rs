//! Screen capture and hardware encoding for Flux streams (docs/STREAMING.md).
//!
//! This crate stops at encoded access units: transport (LiveKit's encoded source, bandwidth
//! estimation, frame encryption) lives in `flux-voice`. It has no LiveKit dependency so the
//! Windows backend type-checks from any host:
//! `cargo check --target x86_64-pc-windows-msvc -p flux-stream`.
//!
//! The contract below is shared by every platform. A backend lives in `mac` or `windows` and is
//! reached through [`platform`]; [`synthetic`] is a GPU-free source for tests and the latency
//! harness.

use std::time::Duration;

pub mod synthetic;

#[cfg(target_os = "macos")]
pub mod mac;
#[cfg(target_os = "macos")]
pub use mac as platform;
/// A software AV1 encoder for measurements on Macs (the stream harness only).
#[cfg(all(target_os = "macos", feature = "soft-av1"))]
pub mod soft_av1;

#[cfg(windows)]
pub mod windows;
#[cfg(windows)]
pub use self::windows as platform;

#[derive(Debug, thiserror::Error)]
pub enum StreamError {
    /// Screen recording isn't allowed (macOS privacy setting, Windows policy).
    #[error("screen capture permission denied")]
    PermissionDenied,
    #[error("capture target not found: {0}")]
    TargetNotFound(String),
    /// No hardware encoder for this codec at this size and rate.
    #[error("no hardware encoder for {0:?} at {1}x{2}@{3}")]
    NoHardwareEncoder(Codec, u32, u32, u32),
    #[error("{0}")]
    Platform(String),
}

pub type Result<T> = std::result::Result<T, StreamError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TargetKind {
    Display,
    Window,
    /// Every window of one application (macOS).
    Application,
}

/// Something that can be captured.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureTarget {
    /// Stable for the life of the target; opaque outside the backend.
    pub id: String,
    pub kind: TargetKind,
    /// Display name, window title or application name.
    pub name: String,
    /// The owning application, for windows.
    pub app_name: Option<String>,
    /// Native size in pixels.
    pub width: u32,
    pub height: u32,
    /// The display's refresh rate (for windows, the display they're on).
    pub refresh_hz: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CaptureConfig {
    pub target_id: String,
    /// `None` keeps the native size. Scaling happens on the GPU.
    pub max_size: Option<(u32, u32)>,
    /// `None` follows the display's refresh rate.
    pub fps: Option<u32>,
    pub cursor: bool,
    /// Capture the target's audio (never Flux's own).
    pub audio: bool,
}

/// One captured frame, still on the GPU. The handle is the platform's surface:
/// a retained `CVPixelBufferRef` (IOSurface-backed) on macOS, an `ID3D11Texture2D` on the
/// encoder's D3D11 device on Windows. Dropping the frame releases it.
pub struct Frame {
    pub width: u32,
    pub height: u32,
    /// When the frame was presented on screen, in microseconds on the monotonic clock
    /// shared with [`now_us`].
    pub timestamp_us: i64,
    /// A repeat of the previous frame (zero-hertz keepalive), not new content.
    pub repeated: bool,
    pub surface: platform_surface::Surface,
}

/// Interleaved 32-bit float stereo at 48 kHz.
pub struct AudioChunk {
    pub timestamp_us: i64,
    pub samples: Vec<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Codec {
    // Ordered by preference (best last), so `max()` picks the best.
    H264,
    Hevc,
    Av1,
}

/// What this machine can encode in hardware.
#[derive(Debug, Clone, PartialEq)]
pub struct EncoderCaps {
    pub codec: Codec,
    pub max_width: u32,
    pub max_height: u32,
    /// Highest frame rate at the maximum size.
    pub max_fps: u32,
    /// Hardware name for diagnostics ("Apple HEVC (HW)", "NVIDIA NVENC AV1").
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentMode {
    /// Games, video: hold the frame rate, give up resolution first.
    Motion,
    /// Text, code: hold the resolution, give up frame rate first.
    Detail,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EncoderConfig {
    pub codec: Codec,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u64,
    pub mode: ContentMode,
    /// Safety keyframe interval; keyframes otherwise come only when requested.
    pub keyframe_interval: Duration,
}

/// One access unit: Annex B for H.264 and HEVC, a temporal unit of OBUs for AV1.
/// A keyframe carries its parameter sets (SPS/PPS/VPS, or the AV1 sequence header).
#[derive(Debug, Clone)]
pub struct EncodedFrame {
    pub codec: Codec,
    pub data: Vec<u8>,
    pub keyframe: bool,
    pub width: u32,
    pub height: u32,
    /// The capture timestamp of the frame this encodes.
    pub timestamp_us: i64,
    /// Time spent in the encoder, for stats.
    pub encode_us: u32,
}

/// A running capture. Frames and audio arrive on the backend's own threads.
pub trait Capturer: Send {
    fn stop(&mut self);
    /// What the capture has done so far. Backends that don't count return the default.
    fn stats(&self) -> CaptureStats {
        CaptureStats::default()
    }
    /// Delivers the last frame again now (as `repeated`), for a keyframe a viewer asked for
    /// while the screen is still. Backends that keep no last frame may ignore it (the next
    /// change, or the zero-hertz repeat, then carries the keyframe).
    fn request_repeat(&mut self) {}
}

/// Counters and diagnostics for a running capture: where frames went, so the harness can tell
/// frames lost to capture from frames lost later (docs/STREAMING.md, "Measured, not assumed").
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CaptureStats {
    /// New frames handed to the frame sink.
    pub frames_delivered: u64,
    /// Zero-hertz repeats of the last frame handed to the sink.
    pub frames_repeated: u64,
    /// Frames the system produced that never reached the sink (lost to capture).
    pub frames_dropped: u64,
    /// Frames left out on purpose to hold `CaptureConfig::fps` below the display's rate.
    pub frames_skipped: u64,
    /// Audio chunks handed to the audio sink.
    pub audio_chunks: u64,
    /// How the capture runs and anything degraded, one line each (which capture API, whether
    /// Flux's own audio is excluded).
    pub notes: Vec<String>,
}

pub type FrameSink = Box<dyn FnMut(Frame) + Send>;
pub type AudioSink = Box<dyn FnMut(AudioChunk) + Send>;

/// A hardware encoder session. `encode` returns as soon as the frame is submitted; encoded
/// frames arrive through the sink given at creation, in order, one per input frame (a frame the
/// encoder drops is reported in [`EncoderStats`], never silently).
pub trait Encoder: Send {
    fn encode(&mut self, frame: &Frame, force_keyframe: bool) -> Result<()>;
    /// New target from the network's estimate; applied without resetting the session.
    fn set_rate(&mut self, bitrate_bps: u64, fps: u32) -> Result<()>;
    fn stats(&self) -> EncoderStats;
    /// The hardware encoder in use, for diagnostics ("NVIDIA NVENC AV1"). Empty if unknown.
    fn name(&self) -> String {
        String::new()
    }
}

pub type EncodedSink = Box<dyn FnMut(EncodedFrame) + Send>;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct EncoderStats {
    pub frames_in: u64,
    pub frames_out: u64,
    pub frames_dropped: u64,
    pub keyframes: u64,
    /// Mean and worst time in the encoder over the last second.
    pub encode_us_mean: u32,
    pub encode_us_max: u32,
}

/// Each backend provides these (see `mac.rs` / `windows.rs`):
///
/// ```ignore
/// pub fn list_targets() -> Result<Vec<CaptureTarget>>;
/// pub fn start_capture(config: &CaptureConfig, frames: FrameSink, audio: Option<AudioSink>)
///     -> Result<Box<dyn Capturer>>;
/// pub fn encoder_caps() -> Vec<EncoderCaps>;
/// pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>>;
/// ```
///
/// and a `platform_surface::Surface` type (below) holding its GPU handle.
pub mod platform_surface {
    #[cfg(target_os = "macos")]
    pub use crate::mac::Surface;
    #[cfg(windows)]
    pub use crate::windows::Surface;
    /// Hosts without a backend only run the synthetic source.
    #[cfg(not(any(target_os = "macos", windows)))]
    pub struct Surface;
}

/// Microseconds on the monotonic clock every timestamp in this crate uses.
pub fn now_us() -> i64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_micros() as i64
}
