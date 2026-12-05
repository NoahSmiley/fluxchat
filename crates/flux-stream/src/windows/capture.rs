//! The capture thread: pulls frames from Windows.Graphics.Capture (or Desktop Duplication),
//! converts and scales them on the GPU into pooled NV12 textures, holds the frame rate, repeats
//! the last frame at a low rate while the screen is still, and hands frames to the sink. Runs on
//! its own thread under MMCSS ("Capture"); audio has its own thread.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

use super::audio::{self, AudioCapture};
use super::convert::{Converter, Rotation};
use super::dda::DdaSource;
use super::device::{gpu, Gpu};
use super::geometry::{output_size, system_interval};
use super::targets::{self, Resolved};
use super::texture::{texture_desc, Surface, SurfaceFormat, TexturePool};
use super::thread::{Com, Mmcss, Signal, WAKE_STOP};
use super::wgc::{self, WgcSource};
use crate::{now_us, AudioSink, CaptureConfig, Capturer, Frame, FrameSink, Result, StreamError};

/// While nothing on screen changes, the last frame is sent again this often ("zero hertz") so
/// viewers who join, or lose packets, get a picture.
const REPEAT_INTERVAL: Duration = Duration::from_millis(200);

/// Textures in flight downstream (encoder queue, the encoder itself, the held last frame) before
/// a new frame counts as dropped rather than overwrite one still in use.
const POOL_SIZE: usize = 8;

/// One frame from a source, borrowed for the duration of the `deliver` call.
pub(crate) struct SourceFrame<'a> {
    pub texture: &'a ID3D11Texture2D,
    /// The part of `texture` holding the picture.
    pub content: RECT,
    pub rotation: Rotation,
    pub timestamp_us: i64,
}

pub(crate) enum Next {
    Frame,
    Timeout,
    /// The target went away (window closed, monitor unplugged).
    Closed,
}

pub(crate) trait Source {
    /// Waits up to `timeout` for a new frame and passes it to `deliver` while it's still held.
    fn next(&mut self, timeout: Duration, deliver: &mut dyn FnMut(SourceFrame<'_>))
        -> Result<Next>;
}

struct Shared {
    stop: AtomicBool,
    signal: Arc<Signal>,
}

pub(crate) struct WinCapturer {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
    audio: Option<AudioCapture>,
}

impl Capturer for WinCapturer {
    fn stop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        self.shared.signal.raise(WAKE_STOP);
        if let Some(audio) = self.audio.as_mut() {
            audio.stop();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for WinCapturer {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn start_capture(
    config: &CaptureConfig,
    frames: FrameSink,
    audio_sink: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    let target = targets::resolve(&config.target_id)?;
    let gpu = gpu()?;
    let shared = Arc::new(Shared {
        stop: AtomicBool::new(false),
        signal: Arc::new(Signal::default()),
    });

    // Audio target: a window's own process tree; for a display, everything but Flux.
    let audio_pid = match &target {
        Resolved::Window { pid, .. } => Some(*pid),
        Resolved::Monitor { .. } => None,
    };

    let want_audio = config.audio;
    let (ready_tx, ready_rx) = mpsc::channel::<Result<()>>();
    let config = config.clone();
    let thread_shared = shared.clone();
    let thread = std::thread::Builder::new()
        .name("flux-capture".into())
        .spawn(move || {
            let _com = Com::init();
            let _mmcss = Mmcss::join("Capture");
            match Session::open(&gpu, &target, &config, &thread_shared) {
                Ok(session) => {
                    let _ = ready_tx.send(Ok(()));
                    session.run(frames, &thread_shared);
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                }
            }
        })
        .map_err(|e| StreamError::Platform(format!("capture thread: {e}")))?;
    let opened = ready_rx.recv().unwrap_or_else(|_| {
        Err(StreamError::Platform(
            "capture thread exited during setup".into(),
        ))
    });
    if let Err(e) = opened {
        let _ = thread.join();
        return Err(e);
    }

    let mut capturer = WinCapturer {
        shared,
        thread: Some(thread),
        audio: None,
    };
    if let (true, Some(sink)) = (want_audio, audio_sink) {
        match audio::start(audio_pid, sink) {
            Ok(a) => capturer.audio = Some(a),
            Err(e) => log::warn!("stream audio unavailable: {e}"),
        }
    }
    Ok(Box::new(capturer))
}

/// Everything the capture thread owns.
struct Session {
    gpu: Arc<Gpu>,
    source: Box<dyn Source>,
    converter: Option<Converter>,
    pool: Arc<TexturePool>,
    out_size: (u32, u32),
    fps: u32,
    /// The display's rate is the most the source produces; below it frames are thinned out.
    thin: bool,
}

impl Session {
    fn open(
        gpu: &Arc<Gpu>,
        target: &Resolved,
        config: &CaptureConfig,
        shared: &Shared,
    ) -> Result<Self> {
        let refresh = target.info().refresh_hz.max(1);
        let fps = config.fps.unwrap_or(refresh).clamp(1, refresh);
        let thin = fps < refresh;
        let min_interval = Some(system_interval(fps, refresh));

        let use_dda = matches!(target, Resolved::Monitor { .. }) && !wgc::supported();
        let (source, native): (Box<dyn Source>, (u32, u32)) = if use_dda {
            let Resolved::Monitor { device, .. } = target else {
                unreachable!()
            };
            let s = DdaSource::open(gpu, device, config.cursor)?;
            let size = s.native_size();
            (Box::new(s), size)
        } else {
            match WgcSource::open(
                gpu,
                target,
                config.cursor,
                min_interval,
                shared.signal.clone(),
            ) {
                Ok(s) => {
                    let size = s.native_size();
                    (Box::new(s), size)
                }
                // WGC present but failing for a monitor: Desktop Duplication can still do it.
                Err(e) if !matches!(e, StreamError::PermissionDenied) => match target {
                    Resolved::Monitor { device, .. } => {
                        log::warn!("Windows.Graphics.Capture failed ({e}); Desktop Duplication");
                        let s = DdaSource::open(gpu, device, config.cursor)?;
                        let size = s.native_size();
                        (Box::new(s), size)
                    }
                    Resolved::Window { .. } => return Err(e),
                },
                Err(e) => return Err(e),
            }
        };

        let out_size = output_size(native, config.max_size);
        let pool = TexturePool::new(gpu, out_size, POOL_SIZE)?;
        Ok(Self {
            gpu: gpu.clone(),
            source,
            converter: None,
            pool,
            out_size,
            fps,
            thin,
        })
    }

    /// Every frame the source produces is converted at once (releasing the source's buffer).
    /// Below the display's rate, a frame that comes before its slot waits as `pending` and goes
    /// out when the slot opens, unless a newer one replaces it first; so the last change on
    /// screen always reaches the stream, however short the burst that made it.
    fn run(mut self, mut sink: FrameSink, shared: &Shared) {
        let interval_us = 1_000_000 / i64::from(self.fps);
        // When the next new frame may go out (only while thinning to the fps cap).
        let mut next_due_us: Option<i64> = None;
        let mut pending: Option<(Surface, i64)> = None;
        let mut last: Option<Surface> = None;
        let mut last_sent = Instant::now();
        // Timestamps handed to the sink only ever increase (a repeat is stamped with the time it
        // is sent; a late-delivered frame may carry an earlier presentation time).
        let mut last_ts = i64::MIN;
        let (width, height) = self.out_size;

        while !shared.stop.load(Ordering::SeqCst) {
            let mut wait = if last.is_some() {
                REPEAT_INTERVAL.saturating_sub(last_sent.elapsed())
            } else {
                Duration::from_millis(100)
            };
            if let (Some(_), Some(due)) = (&pending, next_due_us) {
                let until_due = u64::try_from(due - now_us()).unwrap_or(0);
                wait = wait.min(Duration::from_micros(until_due));
            }
            let wait = wait.max(Duration::from_millis(1));

            // A frame that can't be converted (every pooled texture still held downstream, a
            // GPU error) is dropped.
            let mut converted: Option<(Surface, i64)> = None;
            let next = {
                let gpu = &self.gpu;
                let pool = &self.pool;
                let converter = &mut self.converter;
                let (out_size, fps) = (self.out_size, self.fps);
                let mut deliver = |frame: SourceFrame<'_>| {
                    if let Ok(Some(surface)) = convert(gpu, pool, converter, &frame, out_size, fps)
                    {
                        converted = Some((surface, frame.timestamp_us));
                    }
                };
                self.source.next(wait, &mut deliver)
            };

            match next {
                Ok(Next::Frame | Next::Timeout) => {}
                Ok(Next::Closed) => break,
                Err(e) => {
                    if !self.gpu.alive() {
                        log::warn!("screen capture stopped: the GPU device was lost ({e})");
                        break;
                    }
                    // A failing source shouldn't spin.
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
            }
            if let Some(frame) = converted {
                // A frame superseded before its slot came is left out to hold the frame rate.
                pending = Some(frame);
            }

            let now = now_us();
            // 1 ms of slack absorbs presentation jitter without letting extra frames through.
            let slot_open = !self.thin || next_due_us.is_none_or(|due| now + 1_000 >= due);
            if slot_open {
                if let Some((surface, ts)) = pending.take() {
                    if self.thin {
                        let base = match next_due_us {
                            Some(due) if due >= now - interval_us => due,
                            _ => now, // idle for a while: the schedule restarts here
                        };
                        next_due_us = Some(base + interval_us);
                    }
                    let ts = ts.max(last_ts.saturating_add(1));
                    last_ts = ts;
                    last = Some(surface.clone());
                    last_sent = Instant::now();
                    sink(Frame {
                        width,
                        height,
                        timestamp_us: ts,
                        repeated: false,
                        surface,
                    });
                    continue;
                }
            }
            // Nothing new: repeat the last frame at the zero-hertz rate.
            if pending.is_none() && last_sent.elapsed() >= REPEAT_INTERVAL {
                if let Some(surface) = last.clone() {
                    let ts = now.max(last_ts.saturating_add(1));
                    last_ts = ts;
                    last_sent = Instant::now();
                    sink(Frame {
                        width,
                        height,
                        timestamp_us: ts,
                        repeated: true,
                        surface,
                    });
                }
            }
        }
    }
}

/// Converts one source frame into a pooled NV12 surface. `Ok(None)` when every pooled texture
/// is still held downstream.
fn convert(
    gpu: &Arc<Gpu>,
    pool: &Arc<TexturePool>,
    converter: &mut Option<Converter>,
    frame: &SourceFrame<'_>,
    out_size: (u32, u32),
    fps: u32,
) -> Result<Option<Surface>> {
    let Some(surface) = pool.take()? else {
        return Ok(None);
    };
    let desc = texture_desc(frame.texture);
    let input = (desc.Width, desc.Height);
    if converter.as_ref().is_none_or(|c| c.input_size() != input) {
        *converter = Some(Converter::new(
            gpu,
            input,
            SurfaceFormat::Bgra,
            out_size,
            fps,
        )?);
    }
    let converter = converter.as_mut().expect("set above");
    converter.run(
        frame.texture,
        frame.content,
        frame.rotation,
        surface.texture(),
    )?;
    // Submit now so the encoder (same device, same queue) sees finished pixels and the source
    // buffer can be reused right away.
    // SAFETY: Flush on the multithread-protected immediate context.
    unsafe { gpu.context.Flush() };
    Ok(Some(surface))
}
