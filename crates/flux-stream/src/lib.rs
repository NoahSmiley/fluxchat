//! Screen capture and hardware encoding for Flux streams (docs/STREAMING.md).
//!
//! This crate stops at encoded access units: transport (LiveKit's encoded source, bandwidth
//! estimation, frame encryption) lives in `flux-voice`. It has no LiveKit dependency so the
//! Windows backend type-checks from any host:
//! `cargo check --target x86_64-pc-windows-msvc -p flux-stream`.
//!
//! The contract below is shared by every platform. A backend lives in `mac` or `windows` and is
//! reached through [`platform`] (`list_targets`, `start_capture`, `encoder_caps`,
//! `create_encoder`, and its GPU frame, [`Surface`]).

use std::time::Duration;

// Hosts without a backend probe nothing.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
mod caps;
mod clock;
#[cfg(any(target_os = "macos", windows))]
mod pacer;
#[cfg(any(target_os = "macos", windows))]
mod stats;
#[cfg(target_os = "macos")]
mod synthetic;

pub use caps::set_caps_file;
pub use clock::now_us;

/// The most pixels a stream is captured at: the Source preset takes a target at its own size up
/// to this many (4K worth), keeping its shape; the other presets ask for less.
pub const MAX_CAPTURE_PIXELS: u64 = 3840 * 2160;

/// The size a `width` x `height` target streams at in the Source preset, the largest any preset
/// asks for: its own, scaled down to at most [`MAX_CAPTURE_PIXELS`] keeping its shape (even
/// sides). The encoder probe goes no larger than the attached displays' Source sizes.
pub fn source_size(width: u32, height: u32) -> (u32, u32) {
    fit_within((width, height), Some(SizeBudget::SOURCE))
}

/// How big a capture may be: at most `pixels` pixels and `lines` lines on its short side, its
/// aspect ratio kept, never scaled up ([`fit_within`]). A preset is a budget, not a box, so a
/// target of any shape keeps its shape: a 32:9 display at 1440p gets 3620 x 1018, the 16:9 box
/// would give 2560 x 720. A target that changes shape while it is captured (a window resized)
/// is captured at what the budget gives for its new shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizeBudget {
    pub pixels: u64,
    pub lines: u32,
}

impl SizeBudget {
    /// The Source preset's: the target's own size, up to [`MAX_CAPTURE_PIXELS`].
    pub const SOURCE: SizeBudget = SizeBudget {
        pixels: MAX_CAPTURE_PIXELS,
        lines: u32::MAX,
    };

    /// A named preset's: the pixels of its 16:9 size and its lines.
    pub const fn of_16_9(width: u32, height: u32) -> SizeBudget {
        SizeBudget {
            pixels: width as u64 * height as u64,
            lines: height,
        }
    }
}

/// How long a target's new size must hold before the stream follows it: a window dragged to a new
/// size passes through many, and each one followed is a new encoder session and a keyframe.
pub const RESIZE_SETTLE: Duration = Duration::from_millis(300);

/// The size a `native` target is captured at within `budget` (`None`: its own): scaled down,
/// never up, its aspect ratio kept, both sides even (NV12 and every hardware encoder need even
/// sides).
pub fn fit_within(native: (u32, u32), budget: Option<SizeBudget>) -> (u32, u32) {
    let (w, h) = (f64::from(native.0.max(2)), f64::from(native.1.max(2)));
    let s = budget.map_or(1.0, |b| {
        (b.pixels as f64 / (w * h))
            .sqrt()
            .min(f64::from(b.lines) / w.min(h))
            .min(1.0)
    });
    (
        ((w * s).round() as u32 & !1).max(2),
        ((h * s).round() as u32 & !1).max(2),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every shape keeps its shape: 16:9, 21:9, 32:9, a tall window and an odd-sized one, at a
    /// named preset's budget and at Source.
    #[test]
    fn captures_keep_the_targets_shape() {
        let p1080 = Some(SizeBudget::of_16_9(1920, 1080));
        let p1440 = Some(SizeBudget::of_16_9(2560, 1440));
        assert_eq!(fit_within((1920, 1080), p1080), (1920, 1080));
        assert_eq!(fit_within((2560, 1440), p1080), (1920, 1080));
        assert_eq!(fit_within((3840, 2160), p1440), (2560, 1440));
        // 21:9 and 32:9: the preset's pixels, at the target's shape.
        assert_eq!(fit_within((3440, 1440), p1440), (2968, 1242));
        assert_eq!(fit_within((5120, 1440), p1440), (3620, 1018));
        // A tall window, and a window of odd size: never up, even sides.
        assert_eq!(fit_within((1080, 1920), p1440), (1080, 1920));
        assert_eq!(fit_within((1200, 2400), p1080), (1018, 2036));
        assert_eq!(fit_within((1001, 777), p1080), (1000, 776));
        assert_eq!(fit_within((1001, 777), None), (1000, 776));
        assert_eq!(
            fit_within((1919, 1081), Some(SizeBudget::SOURCE)),
            (1918, 1080)
        );
        // Whatever the shape, the result's aspect ratio is the target's (to within the rounding
        // to even sides), and within the budget.
        for native in [
            (1920, 1080),
            (2560, 1080),
            (1080, 1080),
            (720, 1280),
            (3001, 1999),
            (640, 360),
        ] {
            for budget in [p1080, p1440, Some(SizeBudget::SOURCE), None] {
                let (w, h) = fit_within(native, budget);
                let aspect = |(a, b): (u32, u32)| f64::from(a) / f64::from(b);
                assert!(
                    (aspect((w, h)) / aspect(native) - 1.0).abs() < 0.01,
                    "{native:?} {w}x{h}"
                );
                assert!(w <= native.0.max(2) && h <= native.1.max(2));
                if let Some(b) = budget {
                    assert!(u64::from(w) * u64::from(h) <= b.pixels + u64::from(w + h));
                    assert!(w.min(h) <= b.lines);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub mod mac;
#[cfg(target_os = "macos")]
pub use mac::{self as platform, Surface};

#[cfg(windows)]
pub mod windows;
#[cfg(windows)]
pub use self::windows::{self as platform, Surface};

/// Hosts without a backend capture nothing; the types still build there.
#[cfg(not(any(target_os = "macos", windows)))]
pub struct Surface;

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
    /// `None` keeps the native size. Scaling happens on the GPU, and follows the target when it
    /// changes size (a window resized): frames then come at the budget's size for its new shape.
    pub budget: Option<SizeBudget>,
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
    pub surface: Surface,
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
}

/// A running capture. Frames and audio arrive on the backend's own threads.
pub trait Capturer: Send {
    fn stop(&mut self);
    /// Delivers the last frame again now (as `repeated`), for a keyframe a viewer asked for
    /// while the screen is still. Backends that keep no last frame may ignore it (the next
    /// change, or the zero-hertz repeat, then carries the keyframe).
    fn request_repeat(&mut self) {}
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
    /// Mean and worst time in the encoder over the last second.
    pub encode_us_mean: u32,
    pub encode_us_max: u32,
}
