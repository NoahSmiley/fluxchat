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

pub use capture::{list_targets, start_capture};
pub use surface::{Pool, Surface};

use crate::{
    Codec, ContentMode, EncodedSink, Encoder, EncoderCaps, EncoderConfig, Result, StreamError,
};

pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>> {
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
    CAPS.get_or_init(probe_caps).clone()
}

/// Hardware encoders VideoToolbox lists: (codec, display name).
#[allow(non_upper_case_globals)]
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
            let codec = match codec_type {
                kCMVideoCodecType_H264 => Codec::H264,
                kCMVideoCodecType_HEVC => Codec::Hevc,
                kCMVideoCodecType_AV1 => Codec::Av1,
                _ => continue,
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
        // to encode), and how fast it goes there.
        let Some(&(w, h)) = SIZES.iter().find(|&&(w, h)| {
            encode_run(codec, w, h, 2, 1, false, 20_000_000).is_some_and(|t| t.len() == 2)
        }) else {
            continue;
        };
        // The stream keeps two frames in the encoder (Apple's engines encode two at once:
        // twice the frame rate of one at a time at the same time per frame).
        let fps = encode_run(codec, w, h, 24, 2, true, 40_000_000).and_then(|t| {
            // After warm-up: the first frames include the session's start.
            let (first, last) = (t.get(3)?, t.last()?);
            let n = t.len().saturating_sub(4);
            (n > 0 && last > first).then(|| n as f64 / last.duration_since(*first).as_secs_f64())
        });
        caps.push(EncoderCaps {
            codec,
            max_width: w,
            max_height: h,
            max_fps: fps.map_or(0, |f| f as u32),
            name,
        });
    }
    caps.sort_by(|a, b| b.codec.cmp(&a.codec));
    caps
}

/// Encodes `frames` frames at `w` x `h` with the stream's settings (60 fps), as fast as the
/// encoder takes them with up to `inflight` in it at once, and returns when each came out. With
/// `content`, the frames are the synthetic source's moving picture; otherwise blank.
fn encode_run(
    codec: Codec,
    w: u32,
    h: u32,
    frames: u32,
    inflight: u64,
    content: bool,
    bitrate_bps: u64,
) -> Option<Vec<Instant>> {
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
    // Waits (up to half a second) until fewer than `room` frames are in the encoder.
    let wait = |enc: &encoder::VtEncoder, room: u64| {
        let deadline = Instant::now() + Duration::from_millis(500);
        while {
            let st = enc.stats();
            st.frames_in - st.frames_out - st.frames_dropped >= room
        } && Instant::now() < deadline
        {
            let (lock, cv) = &*done;
            let _ = cv.wait_timeout(lock.lock().unwrap(), Duration::from_millis(2));
        }
    };
    let start = Instant::now();
    for i in 0..frames {
        wait(&enc, inflight);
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
    wait(&enc, 1);
    drop(enc);
    let times = done.0.lock().unwrap().clone();
    Some(times)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A session smaller than the captured frames scales them (on the GPU) itself: the
    /// resolution ladder relies on it. Its output is Annex B, keyframes led by their SPS.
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
            Box::new(move |f| {
                let nal = f.data.starts_with(&[0, 0, 0, 1]).then(|| f.data[4] & 0x1f);
                g2.lock()
                    .unwrap()
                    .push((f.width, f.height, f.keyframe, nal))
            }),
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
        // NAL types: 7 SPS, 1 a non-IDR slice.
        assert_eq!(
            *got,
            vec![
                (1280, 720, true, Some(7)),
                (1280, 720, false, Some(1)),
                (1280, 720, true, Some(7))
            ]
        );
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
            &crate::CaptureConfig {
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
