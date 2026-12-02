//! The seam between audio devices and the voice pipeline.
//!
//! A backend ([`crate::cpal_backend::CpalBackend`] for real devices,
//! [`crate::sim::SimBackend`] for tests and the headless harness) opens
//! streams and calls two handlers from its real-time threads:
//!
//! * [`InputHandler::push`] with captured samples: downmixes to mono and
//!   writes them to a lock-free ring read by the capture thread.
//! * [`OutputHandler::render`] for playback: asks the playout mixer for mono
//!   samples at the device rate and spreads them over the device channels.
//!
//! Neither handler locks (the playout uses a `try_lock` that only fails
//! during a device switch, when no callback runs) or allocates.

use std::any::Any;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread::Thread;

use rtrb::Producer;
use serde::Serialize;

use crate::capture::CaptureShared;
use crate::playout::PlayoutShared;

/// A device stream as opened.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFormat {
    pub device_id: String,
    pub device_name: String,
    pub sample_rate: u32,
    pub channels: u16,
    /// Frames per callback when the backend reports it.
    pub buffer_frames: Option<u32>,
}

/// An input or output device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// Stable identifier (persist it to select the device again).
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub inputs: Vec<DeviceInfo>,
    pub outputs: Vec<DeviceInfo>,
}

/// Why a running stream stopped or misbehaved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamFault {
    /// The device disappeared (unplugged, disabled).
    DeviceLost,
    /// The stream must be rebuilt (sample rate change, route change).
    Invalidated,
    /// A buffer under/overrun inside the backend; the stream keeps running.
    Xrun,
    Other(String),
}

#[derive(Debug, thiserror::Error)]
pub enum AudioError {
    #[error("no {0} device available")]
    NoDevice(&'static str),
    #[error("{0}")]
    Backend(String),
}

/// Called from backend threads when a stream faults.
pub type FaultCallback = Arc<dyn Fn(StreamFault) + Send + Sync + 'static>;

/// A stream that has been built but may not be running yet. Streams are
/// created, started and dropped on the device thread, so they need not be
/// `Send`.
pub trait ActiveStream {
    fn play(&self) -> Result<(), AudioError>;
}

pub struct OpenStream {
    pub format: StreamFormat,
    pub stream: Box<dyn ActiveStream>,
    /// Anything else that must live as long as the stream.
    pub keep_alive: Option<Box<dyn Any>>,
}

pub trait AudioBackend: Send + Sync + 'static {
    /// Human-readable backend name for diagnostics.
    fn name(&self) -> &'static str;

    fn devices(&self) -> DeviceList;

    /// Opens a capture stream on `device` (`None`: the system default),
    /// paused. `make` is called once with the chosen format and returns the
    /// handler the stream's callback feeds.
    fn open_input(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> InputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError>;

    /// Opens a playback stream, paused. See [`AudioBackend::open_input`].
    fn open_output(
        &self,
        device: Option<&str>,
        make: &mut dyn FnMut(&StreamFormat) -> OutputHandler,
        on_fault: FaultCallback,
    ) -> Result<OpenStream, AudioError>;
}

/// Capture callback state: device samples into the capture ring.
pub struct InputHandler {
    tx: Producer<f32>,
    worker: Thread,
    shared: Arc<CaptureShared>,
    channels: usize,
}

impl InputHandler {
    pub(crate) fn new(
        tx: Producer<f32>,
        worker: Thread,
        shared: Arc<CaptureShared>,
        channels: usize,
    ) -> Self {
        Self {
            tx,
            worker,
            shared,
            channels: channels.max(1),
        }
    }

    /// Real-time: interleaved samples from the device, converted with
    /// `to_f32`, downmixed to mono and queued. `latency_us` is the time from
    /// the ADC to this callback, when the backend knows it.
    pub fn push<T: Copy>(
        &mut self,
        data: &[T],
        to_f32: impl Fn(T) -> f32,
        latency_us: Option<u32>,
    ) {
        let ch = self.channels;
        let frames = data.len() / ch;
        let fit = frames.min(self.tx.slots());
        if fit < frames {
            self.shared
                .input_overflows
                .fetch_add((frames - fit) as u64, Ordering::Relaxed);
        }
        if fit > 0 {
            if let Ok(chunk) = self.tx.write_chunk_uninit(fit) {
                let scale = 1.0 / ch as f32;
                chunk.fill_from_iter(data.chunks_exact(ch).take(fit).map(|frame| {
                    if ch == 1 {
                        to_f32(frame[0])
                    } else {
                        frame.iter().map(|&s| to_f32(s)).sum::<f32>() * scale
                    }
                }));
            }
        }
        if let Some(us) = latency_us {
            self.shared.input_latency_us.store(us, Ordering::Relaxed);
        }
        self.worker.unpark();
    }
}

/// Largest block rendered at once; bigger device requests are split.
const RENDER_BLOCK: usize = 4096;

/// Playback callback state: the playout mixer into device buffers.
pub struct OutputHandler {
    playout: Arc<PlayoutShared>,
    mono: Box<[f32]>,
    channels: usize,
}

impl OutputHandler {
    pub(crate) fn new(playout: Arc<PlayoutShared>, channels: usize) -> Self {
        Self {
            playout,
            mono: vec![0.0; RENDER_BLOCK].into_boxed_slice(),
            channels: channels.max(1),
        }
    }

    /// Real-time: fills an interleaved device buffer. `latency_us` is the
    /// time from this callback until the first sample reaches the DAC.
    pub fn render<T: Copy>(
        &mut self,
        out: &mut [T],
        from_f32: impl Fn(f32) -> T,
        latency_us: Option<u32>,
    ) {
        let ch = self.channels;
        if let Some(us) = latency_us {
            self.playout
                .stats
                .device_latency_us
                .store(us, Ordering::Relaxed);
        }
        for block in out.chunks_mut(RENDER_BLOCK * ch) {
            let frames = block.len() / ch;
            let mono = &mut self.mono[..frames];
            self.playout.render(mono);
            for (frame, &s) in block.chunks_exact_mut(ch).zip(mono.iter()) {
                let v = from_f32(s);
                for o in frame {
                    *o = v;
                }
            }
        }
    }
}
