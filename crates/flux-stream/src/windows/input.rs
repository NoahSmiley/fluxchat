//! What the encoders share on their input side: scaling a [`Surface`] to the session's size (on
//! the GPU, only when it isn't that size already), and handing a sink between sessions.

use std::sync::{Arc, Mutex, PoisonError};

use windows::Win32::Foundation::RECT;

use super::convert::{Converter, Rotation};
use super::device::Gpu;
use super::texture::{Surface, SurfaceFormat, TexturePool};
use crate::{EncodedFrame, EncodedSink, Result, StreamError};

/// Converted inputs alive at once (queued, in the encoder, just finished).
const POOL_SIZE: usize = 6;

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
