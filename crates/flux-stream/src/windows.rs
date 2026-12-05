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
mod convert;
mod dda;
mod device;
mod geometry;
mod input;
mod mf;
mod nvenc;
mod preset;
mod probe;
mod targets;
mod texture;
mod thread;
pub mod thumbnails;
mod wgc;

pub use capture::start_capture;
pub use probe::encoder_caps;
pub use targets::list_targets;
pub use texture::Surface;

use crate::{EncodedSink, Encoder, EncoderConfig, Result, StreamError};

/// NVENC where the shared device is an NVIDIA GPU whose driver encodes the codec, else (and
/// when an NVENC session won't open: the session limit, a size) a Media Foundation hardware MFT.
pub fn create_encoder(config: &EncoderConfig, out: EncodedSink) -> Result<Box<dyn Encoder>> {
    if config.width < 2 || config.height < 2 || config.fps == 0 || config.bitrate_bps == 0 {
        return Err(StreamError::Platform(format!(
            "invalid encoder config {config:?}"
        )));
    }
    let gpu = device::gpu()?;
    if gpu.vendor_id == device::VENDOR_NVIDIA && nvenc::available(&gpu, config.codec) {
        // The sink moves into whichever session opens; NVENC is tried with a relay so that a
        // refusal can fall through to Media Foundation.
        let relay = input::SinkRelay::new(out);
        match nvenc::NvencEncoder::new(&gpu, config, relay.sink()) {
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
                )?));
            }
        }
    }
    Ok(Box::new(mf::MfEncoder::new(&gpu, config, out)?))
}
