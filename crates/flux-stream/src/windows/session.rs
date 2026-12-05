//! What the hardware encoders (NVENC, Media Foundation) share: the thread a session runs on and
//! the caller's handle on it, the frame queue, scaling a [`Surface`] to the session's size (on
//! the GPU, only when it isn't that size already), and handing a sink between sessions.

use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Instant;

use windows::core::HRESULT;
use windows::Win32::Foundation::RECT;

use super::convert::{Converter, Rotation};
use super::device::Gpu;
use super::texture::{Surface, SurfaceFormat, TexturePool};
use super::thread::start_thread;
use crate::stats::StatsWindow;
use crate::{EncodedFrame, EncodedSink, Encoder, EncoderStats, Frame, Result, StreamError};

/// Converted inputs alive at once (queued, in the encoder, just finished).
const POOL_SIZE: usize = 6;

/// The caller's side of an encoder session running on its own thread: frames and rate changes
/// go to it as messages, and it keeps the statistics and the error that ended the session.
pub(crate) struct EncoderThread {
    tx: Sender<Msg>,
    thread: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    name: String,
}

#[derive(Default)]
pub(crate) struct Shared {
    stats: Mutex<StatsWindow>,
    failed: Mutex<Option<String>>,
}

impl Shared {
    pub(crate) fn stats(&self) -> MutexGuard<'_, StatsWindow> {
        self.stats.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the session: `encode` reports `error` from now on, so the caller can open another
    /// rather than stream nothing.
    pub(crate) fn fail(&self, error: String) {
        *self.failed.lock().unwrap_or_else(PoisonError::into_inner) = Some(error);
    }
}

pub(crate) enum Msg {
    Frame(Pending),
    Rate {
        bitrate: u64,
        fps: u32,
    },
    Stop,
    /// Media Foundation's event pump: an event from the MFT, or the pump itself failing.
    Event {
        kind: i32,
        status: HRESULT,
    },
    PumpFailed(HRESULT),
}

/// A frame waiting for the encoder.
pub(crate) struct Pending {
    pub surface: Surface,
    pub timestamp_us: i64,
    pub keyframe: bool,
    pub submitted: Instant,
}

impl EncoderThread {
    /// Starts thread `name` (MMCSS "Capture"): `open` makes the session there (given a sender
    /// of the session's own messages) and names it, then `run` drives it until `Stop`.
    pub(crate) fn start<S>(
        name: &str,
        open: impl FnOnce(Sender<Msg>) -> Result<(S, String)> + Send + 'static,
        run: impl FnOnce(S, Receiver<Msg>, &Shared) + Send + 'static,
    ) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared::default());
        let (own_tx, thread_shared) = (tx.clone(), shared.clone());
        let (thread, name) = start_thread(
            name,
            "encoder",
            "Capture",
            move || open(own_tx),
            move |session| run(session, rx, &thread_shared),
        )?;
        Ok(Self {
            tx,
            thread: Some(thread),
            shared,
            name,
        })
    }
}

impl Encoder for EncoderThread {
    fn encode(&mut self, frame: &Frame, force_keyframe: bool) -> Result<()> {
        if let Some(e) = self
            .shared
            .failed
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
        {
            return Err(StreamError::Platform(e));
        }
        self.shared.stats().frame_in();
        self.tx
            .send(Msg::Frame(Pending {
                surface: frame.surface.clone(),
                timestamp_us: frame.timestamp_us,
                keyframe: force_keyframe,
                submitted: Instant::now(),
            }))
            .map_err(|_| StreamError::Platform("encoder stopped".into()))
    }

    fn set_rate(&mut self, bitrate_bps: u64, fps: u32) -> Result<()> {
        self.tx
            .send(Msg::Rate {
                bitrate: bitrate_bps,
                fps: fps.max(1),
            })
            .map_err(|_| StreamError::Platform("encoder stopped".into()))
    }

    fn stats(&self) -> EncoderStats {
        self.shared.stats().snapshot(Instant::now())
    }

    fn name(&self) -> String {
        self.name.clone()
    }
}

impl Drop for EncoderThread {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Drops (and counts) the oldest frames beyond `max`: queueing more would only add latency.
pub(crate) fn trim(queue: &mut VecDeque<Pending>, max: usize, shared: &Shared) {
    while queue.len() > max {
        let dropped = queue.pop_front().expect("non-empty");
        // A keyframe request must survive its frame being dropped.
        if dropped.keyframe {
            if let Some(next) = queue.front_mut() {
                next.keyframe = true;
            }
        }
        shared.stats().dropped(1);
    }
}

pub(crate) struct InputStage {
    gpu: Arc<Gpu>,
    size: (u32, u32),
    fps: u32,
    pool: Option<Arc<TexturePool>>,
    converter: Option<Converter>,
}

impl InputStage {
    pub(crate) fn new(gpu: &Arc<Gpu>, size: (u32, u32), fps: u32) -> Self {
        Self {
            gpu: gpu.clone(),
            size,
            fps,
            pool: None,
            converter: None,
        }
    }

    /// The frame at the session's size: the frame's own surface when it already is (the usual
    /// case: capture produces the stream size), else a GPU-scaled copy.
    pub(crate) fn prepare(&mut self, surface: &Surface) -> Result<Surface> {
        if surface.size() == self.size {
            return Ok(surface.clone());
        }
        if self.pool.is_none() {
            self.pool = Some(TexturePool::new(&self.gpu, self.size, POOL_SIZE)?);
        }
        let out = self
            .pool
            .as_ref()
            .expect("set above")
            .take()?
            .ok_or_else(|| StreamError::Platform("encoder input pool exhausted".into()))?;
        let in_size = surface.size();
        if self
            .converter
            .as_ref()
            .is_none_or(|c| c.input_size() != in_size)
        {
            self.converter = Some(Converter::new(
                &self.gpu,
                in_size,
                SurfaceFormat::Nv12,
                self.size,
                self.fps,
            )?);
        }
        let converter = self.converter.as_mut().expect("set above");
        let whole = RECT {
            left: 0,
            top: 0,
            right: in_size.0 as i32,
            bottom: in_size.1 as i32,
        };
        converter.run(surface.texture(), whole, Rotation::Identity, out.texture())?;
        // SAFETY: Flush on the multithread-protected immediate context.
        unsafe { self.gpu.context.Flush() };
        Ok(out)
    }
}

/// Lends a sink to a session that may fail to open, and takes it back if it does.
pub(crate) struct SinkRelay(Arc<Mutex<Option<EncodedSink>>>);

impl SinkRelay {
    pub(crate) fn new(sink: EncodedSink) -> Self {
        Self(Arc::new(Mutex::new(Some(sink))))
    }

    /// A sink that forwards to the lent one.
    pub(crate) fn sink(&self) -> EncodedSink {
        let inner = self.0.clone();
        Box::new(move |frame: EncodedFrame| {
            if let Some(sink) = inner
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_mut()
            {
                sink(frame);
            }
        })
    }

    /// The original sink back (for the fallback session).
    pub(crate) fn into_sink(self) -> EncodedSink {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
            .unwrap_or_else(|| Box::new(|_| {}))
    }
}
