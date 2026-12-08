//! macOS backend: ScreenCaptureKit capture and VideoToolbox encoding (docs/STREAMING.md). The C
//! frameworks are called through `ffi`, ScreenCaptureKit through objc2.

mod capture;
mod cf;
mod encoder;
mod ffi;
mod surface;
pub mod thumbnails;

use std::time::{Duration, Instant};

pub use capture::{list_targets, start_capture};
use surface::Pool;
pub use surface::Surface;

use crate::caps::{self, Fit, Memo, Size};
use crate::{
    Codec, ContentMode, EncodedSink, Encoder, EncoderCaps, EncoderConfig, Result, StreamError,
};

pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>> {
    let size = (config.width, config.height);
    let caps = caps_covering(&[size]);
    let Some(cap) = caps.iter().find(|c| c.codec == config.codec) else {
        return Err(StreamError::NoHardwareEncoder(
            config.codec,
            config.width,
            config.height,
            config.fps,
        ));
    };
    // VideoToolbox opens sessions at sizes the engine then fails to encode: only sizes that fit
    // what the probe saw encode, by pixel count and longer side (other shapes than the one
    // measured fit that way: 3456 x 2234 encodes in H.264 though 2234 > 2160).
    if !Fit::PixelsAndSide.fits(size, (cap.max_width, cap.max_height)) {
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

/// The sizes the probe falls back to when an engine refuses the size the displays need, largest
/// first (crate::caps::plan_by_cover).
const FALLBACK_SIZES: [Size; 6] = [
    (8192, 4320),
    (7680, 4320),
    (4096, 2304),
    (3840, 2160),
    (2560, 1440),
    (1920, 1080),
];

static CAPS: Memo = Memo::new();

/// The hardware encoders this Mac has, as VideoToolbox lists them, with the largest size each
/// takes up to what the attached displays stream at, and the frame rate it sustains there.
/// Measured the first time (about a second), then kept for this Mac and macOS build, in the run
/// and in the app's file (crate::caps); measured again when a display needs a larger size.
pub fn encoder_caps() -> Vec<EncoderCaps> {
    caps_covering(&[])
}

/// The encoders, measured up to the size every attached display streams at in the Source preset
/// and every one of `sizes`.
fn caps_covering(sizes: &[Size]) -> Vec<EncoderCaps> {
    let mut needs: Vec<Size> = display_sizes()
        .into_iter()
        .map(|(w, h)| crate::source_size(w, h))
        .collect();
    needs.extend_from_slice(sizes);
    let plan = caps::plan_by_cover(&needs, &FALLBACK_SIZES);
    CAPS.caps(
        machine_key().as_deref(),
        &plan,
        Fit::PixelsAndSide,
        probe_caps,
    )
}

/// Every attached display's size in pixels, from CoreGraphics: unlike the shareable content
/// `list_targets` reads, it needs no Screen Recording permission.
pub(crate) fn display_sizes() -> Vec<Size> {
    use ffi::*;
    const MAX: usize = 32;
    let mut ids = [0u32; MAX];
    let mut count = 0u32;
    // SAFETY: the array holds MAX ids and `count` is a valid out-pointer.
    if unsafe { CGGetActiveDisplayList(MAX as u32, ids.as_mut_ptr(), &mut count) } != 0 {
        return Vec::new();
    }
    ids[..(count as usize).min(MAX)]
        .iter()
        .filter_map(|&id| {
            // SAFETY: a display id CoreGraphics just listed; the mode is released after reading.
            unsafe {
                let mode = CGDisplayCopyDisplayMode(id);
                if mode.is_null() {
                    return None;
                }
                let size = (
                    CGDisplayModeGetPixelWidth(mode) as u32,
                    CGDisplayModeGetPixelHeight(mode) as u32,
                );
                CGDisplayModeRelease(mode);
                (size.0 > 0 && size.1 > 0).then_some(size)
            }
        })
        .collect()
}

/// This Mac as the probe's results depend on it: its model and macOS build ("Mac16,7 25E246"),
/// or `None` if either can't be read.
fn machine_key() -> Option<String> {
    fn sysctl(name: &std::ffi::CStr) -> Option<String> {
        let mut buf = [0u8; 128];
        let mut len = buf.len();
        // SAFETY: a NUL-terminated name, a buffer of `len` bytes, nothing written.
        let ok = unsafe {
            ffi::sysctlbyname(
                name.as_ptr(),
                buf.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        } == 0;
        let text = std::str::from_utf8(buf.get(..len)?).ok()?;
        let text = text.trim_end_matches('\0').trim();
        (ok && !text.is_empty()).then(|| text.to_string())
    }
    Some(format!(
        "{} {}",
        sysctl(c"hw.model")?,
        sysctl(c"kern.osversion")?
    ))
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
                _ => continue,
            };
            if hw && !out.iter().any(|(c, _)| *c == codec) {
                out.push((codec, name));
            }
        }
    }
    out
}

/// Measures each hardware engine at the first of `plan` (sizes, largest first) it encodes.
fn probe_caps(plan: &[Size]) -> Vec<EncoderCaps> {
    let mut caps = Vec::new();
    for (codec, name) in hardware_encoders() {
        // The largest size the engine really encodes (a session opens at sizes it then fails
        // to encode), and how fast it goes there.
        let Some(&(w, h)) = plan.iter().find(|&&(w, h)| {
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
        // Measured at what the attached displays stream at, not from 8K down: a session at
        // 8192 x 4320 cost a second and 340 MB.
        let needs: Vec<Size> = display_sizes()
            .into_iter()
            .map(|(w, h)| crate::source_size(w, h))
            .collect();
        eprintln!("displays stream at {needs:?}");
        let plan = caps::plan_by_cover(&needs, &FALLBACK_SIZES);
        assert!(caps
            .iter()
            .all(|c| plan.contains(&(c.max_width, c.max_height))));
        if let Some(cover) = caps::cover(&needs) {
            assert_eq!(plan[0], cover);
            assert!(caps.iter().all(|c| (c.max_width, c.max_height) != (8192, 4320)));
        }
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
