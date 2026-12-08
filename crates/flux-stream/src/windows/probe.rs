//! `encoder_caps()`: what the hardware really does, found by opening real sessions (the same way
//! `create_encoder` would, so NVENC on NVIDIA, the MFT elsewhere) at falling sizes, from the
//! smallest that holds what the attached displays stream at, and timing encodes one frame at a
//! time, as a live stream feeds them.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use windows::core::{Interface, PCWSTR};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
};

use super::device::{gpu, Gpu};
use super::texture::TexturePool;
use crate::caps::{self, Fit, Memo, Size};
use crate::{Codec, ContentMode, EncoderCaps, EncoderConfig, Frame};

/// Sizes tried, largest first, from the smallest with the pixels the attached displays stream at
/// (crate::caps::plan_by_pixels); the first that opens and encodes is the maximum reported.
const SIZES: [Size; 4] = [(3840, 2160), (2560, 1440), (1920, 1080), (1280, 720)];
/// Frames timed per probe (after the first, which includes session warm-up).
const TIMED_FRAMES: u32 = 20;
const FRAME_TIMEOUT: Duration = Duration::from_millis(500);
const FPS_CEILING: u32 = 240;
/// Frames outstanding at once: within both encoders' input queues, so none is dropped.
const IN_FLIGHT: u32 = 2;
/// Outputs needed for a size to count as working.
const MIN_OUTPUTS: u32 = 5;

static CAPS: Memo = Memo::new();

/// What this machine encodes in hardware, best codec last, up to what the attached displays
/// stream at. Measured the first time (about a second), then kept for this GPU, its driver and
/// the system's Media Foundation, in the run and in the app's file (crate::caps); measured again
/// when a display needs more pixels.
pub fn encoder_caps() -> Vec<EncoderCaps> {
    let Ok(gpu) = gpu() else { return Vec::new() };
    let needs: Vec<Size> = super::targets::display_sizes()
        .into_iter()
        .map(|(w, h)| crate::source_size(w, h))
        .collect();
    let plan = caps::plan_by_pixels(&needs, &SIZES);
    CAPS.caps(Some(&machine_key(&gpu)), &plan, Fit::Pixels, |plan| {
        [Codec::H264, Codec::Hevc, Codec::Av1]
            .into_iter()
            .filter_map(|codec| probe(codec, plan))
            .collect()
    })
}

/// The GPU as the probe's results depend on it: its PCI ids, its driver's version and the
/// system's Media Foundation (`mfplat.dll`, updated with Windows), e.g.
/// `10de:2b85:89e11043:a1 driver 32.0.15.6614 mf 10.0.26100.4768`. A part that can't be read is
/// `?`: the result is then kept until the rest changes, or for 30 days.
fn machine_key(gpu: &Gpu) -> String {
    // SAFETY: plain queries on the live adapter.
    let (desc, umd) = unsafe {
        (
            gpu.adapter.GetDesc().ok(),
            gpu.adapter.CheckInterfaceSupport(&IDXGIDevice::IID).ok(),
        )
    };
    let ids = desc.map_or_else(
        || format!("{:04x}:?", gpu.vendor_id),
        |d| {
            format!(
                "{:04x}:{:04x}:{:08x}:{:02x}",
                d.VendorId, d.DeviceId, d.SubSysId, d.Revision
            )
        },
    );
    let driver = umd.map_or_else(
        || "?".to_string(),
        |v| {
            let v = v as u64;
            format!(
                "{}.{}.{}.{}",
                v >> 48,
                (v >> 32) & 0xffff,
                (v >> 16) & 0xffff,
                v & 0xffff
            )
        },
    );
    let mf = file_version("mfplat.dll").unwrap_or_else(|| "?".to_string());
    format!("{ids} driver {driver} mf {mf}")
}

/// A system DLL's file version ("10.0.26100.4768"), found as LoadLibrary would find it.
fn file_version(name: &str) -> Option<String> {
    let wide = windows::core::HSTRING::from(name);
    // SAFETY: the version block is read into a buffer we own; VerQueryValueW returns a pointer
    // into that buffer, which is read before it is dropped.
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(wide.as_ptr()), None, size, block.as_mut_ptr().cast()).ok()?;
        let mut ptr = std::ptr::null_mut();
        let mut len = 0u32;
        if !VerQueryValueW(
            block.as_ptr().cast(),
            windows::core::w!("\\"),
            &mut ptr,
            &mut len,
        )
        .as_bool()
            || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let info = std::ptr::read_unaligned(ptr as *const VS_FIXEDFILEINFO);
        Some(format!(
            "{}.{}.{}.{}",
            info.dwFileVersionMS >> 16,
            info.dwFileVersionMS & 0xffff,
            info.dwFileVersionLS >> 16,
            info.dwFileVersionLS & 0xffff
        ))
    }
}

/// The codec measured at the first of `plan` (sizes, largest first) a session opens and encodes.
fn probe(codec: Codec, plan: &[Size]) -> Option<EncoderCaps> {
    plan.iter().find_map(|&(w, h)| {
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
