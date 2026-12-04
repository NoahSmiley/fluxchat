//! Windows backend (docs/STREAMING.md, "Windows"): Windows.Graphics.Capture (DXGI Desktop
//! Duplication as the monitor fallback) into `ID3D11Texture2D`s on one shared D3D11 device,
//! scaled and converted to NV12 by the D3D11 video processor, encoded by NVENC (NVIDIA, driven
//! directly) or Media Foundation hardware MFTs (NVIDIA, AMD, Intel); stream audio from WASAPI
//! process loopback. Frames stay on the GPU from capture to encoder.
//!
//! Threads: capture, audio and each encoder run on their own threads under MMCSS.

mod audio;
mod bitstream;
mod capture;
mod clock;
mod convert;
mod dda;
mod device;
mod geometry;
mod input;
mod mf;
mod nvenc;
mod preset;
mod probe;
mod stats;
mod targets;
mod texture;
mod thread;
pub mod thumbnails;
mod wgc;

pub use capture::CaptureOptions;
pub use texture::{Surface, SurfaceFormat};

use crate::{
    AudioSink, CaptureConfig, CaptureTarget, Capturer, EncodedSink, Encoder, EncoderCaps,
    EncoderConfig, FrameSink, Result, StreamError,
};

/// Monitors, then visible top-level windows (not Flux's own).
pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    targets::list_targets()
}

/// Starts capturing with the default [`CaptureOptions`] (NV12 frames, 5 Hz zero-hertz repeat).
pub fn start_capture(
    config: &CaptureConfig,
    frames: FrameSink,
    audio: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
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

/// Which hardware encoder API a session uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EncoderBackend {
    /// NVENC where the shared device is an NVIDIA GPU and the driver supports the codec, else
    /// Media Foundation.
    Auto,
    /// NVIDIA Video Codec SDK, `nvEncodeAPI64.dll` loaded at run time.
    Nvenc,
    /// A Media Foundation hardware encoder MFT on the shared device's GPU.
    MediaFoundation,
}

/// Windows-specific encoder settings beyond [`EncoderConfig`].
#[derive(Debug, Clone, PartialEq)]
pub struct EncoderOptions {
    pub backend: EncoderBackend,
    /// NVENC only: refresh the picture with a moving column of intra blocks instead of relying
    /// on keyframes alone after loss. Requested keyframes are still full IDR frames.
    pub intra_refresh: bool,
}

impl Default for EncoderOptions {
    fn default() -> Self {
        Self {
            backend: EncoderBackend::Auto,
            intra_refresh: false,
        }
    }
}

/// What this machine encodes in hardware, best codec last. Probed by opening real sessions on
/// the shared device and timing encodes; cached after the first call (about a second).
pub fn encoder_caps() -> Vec<EncoderCaps> {
    probe::encoder_caps()
}

pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>> {
    create_encoder_with(config, &EncoderOptions::default(), out)
}

/// [`create_encoder`] with Windows-specific options (backend choice, intra refresh).
pub fn create_encoder_with(
    config: &EncoderConfig,
    options: &EncoderOptions,
    out: EncodedSink,
) -> Result<Box<dyn Encoder>> {
    if config.width < 2 || config.height < 2 || config.fps == 0 || config.bitrate_bps == 0 {
        return Err(StreamError::Platform(format!(
            "invalid encoder config {config:?}"
        )));
    }
    let gpu = device::gpu()?;
    match options.backend {
        EncoderBackend::Nvenc => Ok(Box::new(nvenc::NvencEncoder::new(
            &gpu, config, options, out,
        )?)),
        EncoderBackend::MediaFoundation => Ok(Box::new(mf::MfEncoder::new(&gpu, config, out)?)),
        EncoderBackend::Auto => {
            if gpu.vendor_id == device::VENDOR_NVIDIA && nvenc::available(&gpu, config.codec) {
                // The sink moves into whichever session opens; NVENC is tried with a relay so
                // that a refusal (session limit, size) can fall through to Media Foundation.
                let relay = input::SinkRelay::new(out);
                match nvenc::NvencEncoder::new(&gpu, config, options, relay.sink()) {
                    Ok(e) => return Ok(Box::new(e)),
                    Err(e) => {
                        log::info!(
                            "NVENC {:?} at {}x{}: {e}; trying Media Foundation",
                            config.codec,
                            config.width,
                            config.height
                        );
                        return Ok(Box::new(mf::MfEncoder::new(
                            &gpu,
                            config,
                            relay.into_sink(),
                        )?))
                    }
                }
            }
            Ok(Box::new(mf::MfEncoder::new(&gpu, config, out)?))
        }
    }
}

/// The D3D11 device every [`Surface`] lives on, for sources that make their own textures.
pub fn d3d11_device() -> Result<windows::Win32::Graphics::Direct3D11::ID3D11Device> {
    texture::shared_device()
}

/// The GPU the backend runs on (diagnostics).
pub fn adapter_name() -> Result<String> {
    Ok(device::gpu()?.adapter_name.clone())
}
