//! `encoder_caps()`: what the hardware really does, found by opening real sessions (the same way
//! `create_encoder` would, so NVENC on NVIDIA, the MFT elsewhere) at falling sizes from 4K and
//! timing encodes one frame at a time, as a live stream feeds them.

use std::sync::mpsc;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::device::gpu;
use super::texture::TexturePool;
use crate::{Codec, ContentMode, EncoderCaps, EncoderConfig, Frame};

/// Sizes tried, largest first; the first that opens and encodes is the maximum reported.
const SIZES: [(u32, u32); 4] = [(3840, 2160), (2560, 1440), (1920, 1080), (1280, 720)];
/// Frames timed per probe (after the first, which includes session warm-up).
const TIMED_FRAMES: u32 = 20;
const FRAME_TIMEOUT: Duration = Duration::from_millis(500);
const FPS_CEILING: u32 = 240;
/// Frames outstanding at once: within both encoders' input queues, so none is dropped.
const IN_FLIGHT: u32 = 2;
/// Outputs needed for a size to count as working.
const MIN_OUTPUTS: u32 = 5;

/// The adapter (LUID low, high) the caps were probed on, and the caps.
type Probed = ((u32, i32), Vec<EncoderCaps>);

/// What this machine encodes in hardware, best codec last; cached after the first call (about
/// a second).
pub fn encoder_caps() -> Vec<EncoderCaps> {
    static CACHE: Mutex<Option<Probed>> = Mutex::new(None);
    let Ok(gpu) = gpu() else { return Vec::new() };
    let key = (gpu.luid.LowPart, gpu.luid.HighPart);
    let mut cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((k, caps)) = cache.as_ref() {
        if *k == key {
            return caps.clone();
        }
    }
    let caps: Vec<EncoderCaps> = [Codec::H264, Codec::Hevc, Codec::Av1]
        .into_iter()
        .filter_map(probe)
        .collect();
    *cache = Some((key, caps.clone()));
    caps
}

fn probe(codec: Codec) -> Option<EncoderCaps> {
    SIZES.iter().find_map(|&(w, h)| {
        let (fps, name) = timed(codec, w, h)?;
        Some(EncoderCaps {
            codec,
            max_width: w,
            max_height: h,
            max_fps: fps,
            name,
        })
    })
}

/// Opens a session at `w`x`h` and returns (frames per second it sustains with at most
/// [`IN_FLIGHT`] frames outstanding, as a live stream feeds it; encoder name), or `None` if it
/// won't open or encode at that size.
fn timed(codec: Codec, w: u32, h: u32) -> Option<(u32, String)> {
    let gpu = gpu().ok()?;
    let config = EncoderConfig {
        codec,
        width: w,
        height: h,
        fps: 60,
        bitrate_bps: 20_000_000,
        mode: ContentMode::Motion,
        keyframe_interval: Duration::from_secs(10),
    };
    let (tx, rx) = mpsc::channel::<()>();
    let mut encoder = super::create_encoder(
        &config,
        Box::new(move |_| {
            let _ = tx.send(());
        }),
    )
    .ok()?;
    let name = encoder.name();
    let pool = TexturePool::new(&gpu, (w, h), 1).ok()?;
    let surface = pool.take().ok()??;

    // Keep up to IN_FLIGHT frames outstanding (an encoder may hold one before its first output);
    // if nothing comes back in time, offer another frame before giving up. Timed from the first
    // output to the last, so session warm-up doesn't count.
    let total = TIMED_FRAMES + 1;
    let (mut sent, mut received) = (0u32, 0u32);
    let (mut first, mut last) = (None, None);
    let frame = |i: u32| Frame {
        width: w,
        height: h,
        timestamp_us: i64::from(i) * 16_667,
        repeated: false,
        surface: surface.clone(),
    };
    loop {
        while sent < total && sent - received < IN_FLIGHT {
            encoder.encode(&frame(sent), false).ok()?;
            sent += 1;
        }
        match rx.recv_timeout(FRAME_TIMEOUT) {
            Ok(()) => {
                received += 1;
                let now = Instant::now();
                first.get_or_insert(now);
                last = Some(now);
                if received >= total {
                    break;
                }
            }
            Err(_) if sent < total => {
                // Primed deeper than expected (or a frame was dropped): offer one more.
                encoder.encode(&frame(sent), false).ok()?;
                sent += 1;
            }
            Err(_) => break,
        }
    }
    if received < MIN_OUTPUTS {
        return None;
    }
    let elapsed = last?.duration_since(first?).as_secs_f64().max(1e-6);
    let fps = (f64::from(received - 1) / elapsed).floor() as u32;
    Some((fps.clamp(1, FPS_CEILING), name))
}
