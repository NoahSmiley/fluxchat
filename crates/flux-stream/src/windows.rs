//! Windows backend (docs/STREAMING.md, "Windows"): Windows.Graphics.Capture (DXGI Desktop
//! Duplication as the monitor fallback) into `ID3D11Texture2D`s on one shared D3D11 device,
//! scaled and converted to NV12 by the D3D11 video processor; stream audio from WASAPI process
//! loopback. Encoding is to follow.
//!
//! Threads: capture and audio run on their own threads under MMCSS.

mod audio;
mod capture;
mod clock;
mod convert;
mod dda;
mod device;
mod geometry;
mod targets;
mod texture;
mod thread;
mod wgc;

pub use capture::CaptureOptions;
pub use texture::{Surface, SurfaceFormat};

use crate::{AudioSink, CaptureConfig, CaptureTarget, Capturer, FrameSink, Result};

/// Monitors, then visible top-level windows (not Flux's own).
pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    targets::list_targets()
}

/// Starts capturing with the default [`CaptureOptions`] (NV12 frames, 5 Hz zero-hertz repeat).
pub fn start_capture(config: &CaptureConfig, frames: FrameSink, audio: Option<AudioSink>) -> Result<Box<dyn Capturer>> {
    capture::start(config, &CaptureOptions::default(), frames, audio)
}

/// [`start_capture`] with Windows-specific options.
pub fn start_capture_with(
    config: &CaptureConfig,
    options: &CaptureOptions,
    frames: FrameSink,
    audio: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    capture::start(config, options, frames, audio)
}

/// The D3D11 device every [`Surface`] lives on, for sources that make their own textures.
pub fn d3d11_device() -> Result<windows::Win32::Graphics::Direct3D11::ID3D11Device> {
    texture::shared_device()
}

/// The GPU the backend runs on (diagnostics).
pub fn adapter_name() -> Result<String> {
    Ok(device::gpu()?.adapter_name.clone())
}
