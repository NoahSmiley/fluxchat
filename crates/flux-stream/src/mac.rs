//! macOS backend: ScreenCaptureKit capture and VideoToolbox encoding (docs/STREAMING.md).
//!
//! * [`capture`]: `SCStream` per target, NV12 IOSurfaces at the display's rate, zero-hertz
//!   repeats of a still screen, app audio without Flux's own.
//! * [`encoder`]: `VTCompressionSession` in low-latency mode, Annex B / OBU output.
//! * [`surface`]: the retained `CVPixelBuffer` a [`crate::Frame`] carries, and an IOSurface
//!   pool for the synthetic source.
//! * [`thumbnails`]: still pictures of targets for the Go Live picker (`SCScreenshotManager`).
//!
//! The C frameworks are called through `ffi`; ScreenCaptureKit through objc2. Unsafe code
//! stays in those modules, each call commented with what it relies on.

pub mod capture;
mod cf;
pub mod clock;
pub mod encoder;
mod ffi;
pub mod surface;
pub mod thumbnails;

use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub use surface::{Pool, Surface};

use crate::{
    AudioSink, CaptureConfig, CaptureTarget, Capturer, Codec, ContentMode, EncodedSink, Encoder,
    EncoderCaps, EncoderConfig, FrameSink, Result, StreamError,
};

pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    capture::list_targets()
}

pub fn start_capture(
    config: &CaptureConfig,
    frames: FrameSink,
    audio: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    capture::start_capture(config, frames, audio)
}

/// Whether this process may record the screen (without prompting).
pub fn screen_capture_allowed() -> bool {
    // SAFETY: a plain query.
    unsafe { ffi::CGPreflightScreenCaptureAccess() }
}

pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>> {
    #[cfg(feature = "soft-av1")]
    if config.codec == Codec::Av1 && crate::soft_av1::enabled() {
        return Ok(Box::new(crate::soft_av1::SoftAv1Encoder::new(config, out)?));
    }
    let caps = encoder_caps();
    let Some(cap) = caps.iter().find(|c| c.codec == config.codec) else {
        return Err(StreamError::NoHardwareEncoder(
            config.codec,
            config.width,
            config.height,
            config.fps,
        ));
    };
    // The probe finds the largest 16:9 size the engine encodes; other shapes fit by their
    // pixel count and longer side (3456 x 2234 encodes in H.264 though 2234 > 2160).
    let longest = cap.max_width.max(cap.max_height);
    if config.width as u64 * config.height as u64 > cap.max_width as u64 * cap.max_height as u64
        || config.width.max(config.height) > longest
    {
        return Err(StreamError::NoHardwareEncoder(
            config.codec,
            config.width,
            config.height,
            config.fps,
        ));
    }
    // The session is created with RequireHardwareAcceleratedVideoEncoder: it exists only on
    // the hardware engine.
    Ok(Box::new(encoder::VtEncoder::new(config, out)?))
}

/// The hardware encoders this Mac has, as VideoToolbox lists them, with the largest size each
/// takes and the frame rate it sustains there (measured once per process, about a second).
pub fn encoder_caps() -> Vec<EncoderCaps> {
    static CAPS: OnceLock<Vec<EncoderCaps>> = OnceLock::new();
    #[allow(unused_mut)]
    let mut caps = CAPS.get_or_init(probe_caps).clone();
    #[cfg(feature = "soft-av1")]
    if crate::soft_av1::enabled() && !caps.iter().any(|c| c.codec == Codec::Av1) {
        caps.push(crate::soft_av1::caps());
    }
    caps
}

/// Hardware encoders VideoToolbox lists: (codec, display name).
fn hardware_encoders() -> Vec<(Codec, String)> {
    use ffi::*;
    let mut out = Vec::new();
    // SAFETY: the list comes back +1 (released by Cf); entries are dictionaries of CF values.
    unsafe {
        let mut list: CFArrayRef = std::ptr::null();
        if VTCopyVideoEncoderList(std::ptr::null(), &mut list) != 0 {
            return out;
        }
        let Some(list) = cf::Cf::from_create(list) else {
            return out;
        };
        for i in 0..CFArrayGetCount(list.as_ptr()) {
            let e = CFArrayGetValueAtIndex(list.as_ptr(), i);
            let hw = cf::get_bool(CFDictionaryGetValue(
                e,
                kVTVideoEncoderList_IsHardwareAccelerated,
            ))
            .unwrap_or(false);
            let codec_type = cf::get_i64(CFDictionaryGetValue(e, kVTVideoEncoderList_CodecType))
                .unwrap_or(0) as u32;
            let name = cf::get_string(CFDictionaryGetValue(e, kVTVideoEncoderList_DisplayName))
                .unwrap_or_default();
            let codec = if codec_type == kCMVideoCodecType_H264 {
                Codec::H264
            } else if codec_type == kCMVideoCodecType_HEVC {
                Codec::Hevc
            } else if codec_type == kCMVideoCodecType_AV1 {
                Codec::Av1
            } else {
                continue;
            };
            if hw && !out.iter().any(|(c, _)| *c == codec) {
                out.push((codec, name));
            }
        }
    }
    out
}

fn probe_caps() -> Vec<EncoderCaps> {
    const SIZES: [(u32, u32); 6] = [
        (8192, 4320),
        (7680, 4320),
        (4096, 2304),
        (3840, 2160),
        (2560, 1440),
        (1920, 1080),
    ];
    let mut caps = Vec::new();
    for (codec, name) in hardware_encoders() {
        // The largest size the engine really encodes (a session opens at sizes it then fails
        // to encode), and how fast it goes there, one frame at a time.
        let Some(&(w, h)) = SIZES.iter().find(|&&(w, h)| {
            bench_encoder(codec, w, h, 2, false, 20_000_000).is_some_and(|b| b.frames_out == 2)
        }) else {
            continue;
        };
        // The stream keeps two frames in the encoder (Apple's engines encode two at once:
        // twice the frame rate of one at a time at the same time per frame).
        let fps = bench_throughput(codec, w, h, 24, 2, 40_000_000).map_or(0, |f| f as u32);
        caps.push(EncoderCaps {
            codec,
            max_width: w,
            max_height: h,
            max_fps: fps,
            name,
        });
    }
    caps.sort_by(|a, b| b.codec.cmp(&a.codec));
    caps
}

/// Frames per second the encoder sustains at `w` x `h` with up to `inflight` frames in it at
/// once (the synthetic source's moving picture, as fast as it takes them, after warm-up).
pub fn bench_throughput(
    codec: Codec,
    w: u32,
    h: u32,
    frames: u32,
    inflight: u64,
    bitrate_bps: u64,
) -> Option<f64> {
    use std::sync::{Arc, Condvar, Mutex};
    let pool = Pool::nv12(w, h, 4).ok()?;
    let mut renderer = crate::synthetic::Renderer::new(w, h);
    let surfaces: Vec<Surface> = (0..4)
        .map(|i| {
            let mut s = pool.get()?;
            let mut m = s.write();
            let (y, ys) = m.plane_mut(0);
            let (yp, ylen) = (y.as_mut_ptr(), y.len());
            let (uv, uvs) = m.plane_mut(1);
            // SAFETY: the two planes of one locked buffer do not overlap.
            let y = unsafe { std::slice::from_raw_parts_mut(yp, ylen) };
            renderer.render_nv12(i as u64 * 7, y, ys, uv, uvs);
            drop(m);
            Ok::<_, StreamError>(s)
        })
        .collect::<Result<_>>()
        .ok()?;
    let done = Arc::new((Mutex::new(Vec::<Instant>::new()), Condvar::new()));
    let d2 = done.clone();
    let config = EncoderConfig {
        codec,
        width: w,
        height: h,
        fps: 60,
        bitrate_bps,
        mode: ContentMode::Motion,
        keyframe_interval: Duration::from_secs(60),
    };
    let mut enc = encoder::VtEncoder::new(
        &config,
        Box::new(move |_| {
            d2.0.lock().unwrap().push(Instant::now());
            d2.1.notify_all();
        }),
    )
    .ok()?;
    let start = Instant::now();
    for i in 0..frames {
        // Wait for room in the encoder.
        let deadline = Instant::now() + Duration::from_millis(500);
        loop {
            let st = enc.stats();
            if st.frames_in - st.frames_out - st.frames_dropped < inflight
                || Instant::now() > deadline
            {
                break;
            }
            let (lock, cv) = &*done;
            let got = lock.lock().unwrap();
            let _ = cv.wait_timeout(got, Duration::from_millis(2)).unwrap();
        }
        let frame = crate::Frame {
            width: w,
            height: h,
            timestamp_us: i as i64 * 16_667,
            repeated: false,
            surface: surfaces[i as usize % 4].clone(),
        };
        enc.encode(&frame, false).ok()?;
        if start.elapsed() > Duration::from_secs(5) {
            break;
        }
    }
    let deadline = Instant::now() + Duration::from_millis(500);
    while {
        let st = enc.stats();
        st.frames_in > st.frames_out + st.frames_dropped
    } && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(1));
    }
    drop(enc);
    let got = done.0.lock().unwrap();
    // After warm-up: the first frames include the session's start.
    let (first, last) = (got.get(3)?, got.last()?);
    let n = got.len().saturating_sub(4);
    (n > 0 && last > first).then(|| n as f64 / last.duration_since(*first).as_secs_f64())
}

/// What [`bench_encoder`] measured.
#[derive(Debug, Clone, Copy, Default)]
pub struct EncoderBench {
    pub frames_out: u32,
    pub frames_dropped: u32,
    pub bytes: u64,
    /// Time in the encoder per frame after warm-up (the first two frames), mean and worst.
    pub encode_us_mean: u32,
    pub encode_us_max: u32,
    /// Sizes after warm-up: mean and largest frame, bytes.
    pub bytes_mean: u32,
    pub bytes_max: u32,
}

/// Encodes `frames` frames at `w` x `h` with the stream's settings (60 fps), one at a time
/// (as the pipeline does: the low-latency encoder drops a frame handed in while another is
/// still in it), and reports how long each took. With `content`, the frames are the synthetic
/// source's moving picture; otherwise blank.
pub fn bench_encoder(
    codec: Codec,
    w: u32,
    h: u32,
    frames: u32,
    content: bool,
    bitrate_bps: u64,
) -> Option<EncoderBench> {
    use std::sync::{Arc, Condvar, Mutex};
    let pool = Pool::nv12(w, h, 4).ok()?;
    let mut renderer = content.then(|| crate::synthetic::Renderer::new(w, h));
    let surfaces: Vec<Surface> = (0..4)
        .map(|i| {
            let mut s = pool.get()?;
            if let Some(renderer) = renderer.as_mut() {
                let mut m = s.write();
                let (y, ys) = m.plane_mut(0);
                let (yp, ylen) = (y.as_mut_ptr(), y.len());
                let (uv, uvs) = m.plane_mut(1);
                // SAFETY: the two planes of one locked buffer do not overlap.
                let y = unsafe { std::slice::from_raw_parts_mut(yp, ylen) };
                renderer.render_nv12(i as u64 * 7, y, ys, uv, uvs);
            }
            Ok::<_, StreamError>(s)
        })
        .collect::<Result<_>>()
        .ok()?;
    let done = Arc::new((Mutex::new(Vec::<(u32, usize)>::new()), Condvar::new()));
    let d2 = done.clone();
    let config = EncoderConfig {
        codec,
        width: w,
        height: h,
        fps: 60,
        bitrate_bps,
        mode: ContentMode::Motion,
        keyframe_interval: Duration::from_secs(60),
    };
    let mut enc = encoder::VtEncoder::new(
        &config,
        Box::new(move |f| {
            d2.0.lock().unwrap().push((f.encode_us, f.data.len()));
            d2.1.notify_all();
        }),
    )
    .ok()?;
    let start = Instant::now();
    for i in 0..frames {
        let frame = crate::Frame {
            width: w,
            height: h,
            timestamp_us: i as i64 * 16_667,
            repeated: false,
            surface: surfaces[i as usize % 4].clone(),
        };
        enc.encode(&frame, false).ok()?;
        // Wait for this frame (or for the encoder to report it dropped).
        let (lock, cv) = &*done;
        let mut got = lock.lock().unwrap();
        let deadline = Instant::now() + Duration::from_millis(500);
        while got.len() < (i + 1 - enc.stats().frames_dropped as u32) as usize
            && Instant::now() < deadline
        {
            got = cv.wait_timeout(got, Duration::from_millis(5)).unwrap().0;
        }
        if start.elapsed() > Duration::from_secs(5) {
            break;
        }
    }
    let dropped = enc.stats().frames_dropped as u32;
    drop(enc);
    let got = done.0.lock().unwrap();
    let steady: Vec<u32> = got.iter().skip(2).map(|(us, _)| *us).collect();
    let sizes: Vec<u32> = got.iter().skip(2).map(|(_, n)| *n as u32).collect();
    Some(EncoderBench {
        frames_out: got.len() as u32,
        frames_dropped: dropped,
        bytes: got.iter().map(|(_, n)| *n as u64).sum(),
        encode_us_mean: (steady.iter().map(|v| *v as u64).sum::<u64>() / steady.len().max(1) as u64)
            as u32,
        encode_us_max: steady.iter().copied().max().unwrap_or(0),
        bytes_mean: (sizes.iter().map(|v| *v as u64).sum::<u64>() / sizes.len().max(1) as u64)
            as u32,
        bytes_max: sizes.iter().copied().max().unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A session smaller than the captured frames scales them (on the GPU) itself: the
    /// resolution ladder relies on it.
    #[test]
    fn the_encoder_scales_larger_frames_to_its_size() {
        use std::sync::{Arc, Mutex};
        let pool = Pool::nv12(2560, 1440, 2).unwrap();
        let got = Arc::new(Mutex::new(Vec::new()));
        let g2 = got.clone();
        let config = EncoderConfig {
            codec: Codec::H264,
            width: 1280,
            height: 720,
            fps: 60,
            bitrate_bps: 4_000_000,
            mode: ContentMode::Motion,
            keyframe_interval: Duration::from_secs(60),
        };
        let mut enc = create_encoder(
            &config,
            Box::new(move |f| g2.lock().unwrap().push((f.width, f.height, f.keyframe))),
        )
        .unwrap();
        for i in 0..3 {
            let s = pool.get().unwrap();
            enc.encode(
                &crate::Frame {
                    width: 2560,
                    height: 1440,
                    timestamp_us: i * 16_667,
                    repeated: false,
                    surface: s,
                },
                i == 2,
            )
            .unwrap();
            std::thread::sleep(Duration::from_millis(30));
        }
        drop(enc);
        let got = got.lock().unwrap();
        assert_eq!(
            *got,
            vec![(1280, 720, true), (1280, 720, false), (1280, 720, true)]
        );
    }

    /// Encode speed per size and codec (`cargo test -p flux-stream bench -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn bench() {
        let sizes: Vec<(u32, u32)> = match std::env::var("FLUX_BENCH_SIZES") {
            Ok(v) => v
                .split(',')
                .filter_map(|s| s.split_once('x'))
                .map(|(a, b)| (a.parse().unwrap(), b.parse().unwrap()))
                .collect(),
            Err(_) => vec![
                (1280, 720),
                (1920, 1080),
                (2560, 1440),
                (3456, 2234),
                (3840, 2160),
            ],
        };
        for (w, h) in sizes {
            for codec in [Codec::H264, Codec::Hevc] {
                let bps = std::env::var("FLUX_BENCH_BPS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or((w as u64 * h as u64 * 60) / 10);
                eprintln!(
                    "{codec:?} {w}x{h}: {:?}",
                    bench_encoder(codec, w, h, 60, true, bps)
                );
            }
        }
    }

    #[test]
    fn lists_real_hardware_encoders() {
        let caps = encoder_caps();
        for c in &caps {
            eprintln!("{c:?}");
        }
        assert!(caps.iter().any(|c| c.codec == Codec::H264));
        assert!(caps.iter().all(|c| c.max_fps > 0 && c.max_width >= 1920));
    }

    /// Captures the main display for two seconds (needs Screen Recording permission:
    /// `cargo test -p flux-stream captures_the_display -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn captures_the_display() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;
        let targets = list_targets().expect("targets");
        for t in &targets {
            eprintln!("{t:?}");
        }
        let display = targets
            .iter()
            .find(|t| t.kind == crate::TargetKind::Display)
            .expect("a display");
        let (new, repeated, audio) = (
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
        );
        let (n2, r2, a2) = (new.clone(), repeated.clone(), audio.clone());
        let lag = Arc::new(std::sync::atomic::AtomicI64::new(0));
        let lag2 = lag.clone();
        let mut cap = start_capture(
            &CaptureConfig {
                target_id: display.id.clone(),
                max_size: None,
                fps: None,
                cursor: true,
                audio: true,
            },
            Box::new(move |f| {
                assert!(f.surface.is_iosurface());
                assert_eq!(f.surface.pixel_format(), u32::from_be_bytes(*b"420v"));
                if !f.repeated {
                    lag2.store(crate::now_us() - f.timestamp_us, Ordering::Relaxed);
                }
                if f.repeated { &r2 } else { &n2 }.fetch_add(1, Ordering::Relaxed);
            }),
            Some(Box::new(move |c| {
                assert_eq!(c.samples.len() % 2, 0);
                a2.fetch_add(c.samples.len() as u64 / 2, Ordering::Relaxed);
            })),
        )
        .expect("capture");
        std::thread::sleep(Duration::from_secs(2));
        cap.request_repeat();
        std::thread::sleep(Duration::from_millis(50));
        cap.stop();
        eprintln!(
            "new {} repeated {} audio frames {} last delivery lag {} us",
            new.load(Ordering::Relaxed),
            repeated.load(Ordering::Relaxed),
            audio.load(Ordering::Relaxed),
            lag.load(Ordering::Relaxed)
        );
        assert!(new.load(Ordering::Relaxed) + repeated.load(Ordering::Relaxed) > 5);
        assert!(repeated.load(Ordering::Relaxed) >= 1);
    }
}
