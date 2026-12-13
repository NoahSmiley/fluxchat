//! The capture thread: pulls frames from Windows.Graphics.Capture (or Desktop Duplication),
//! converts and scales them on the GPU into pooled NV12 textures, holds the frame rate, repeats
//! the last frame at a low rate while the screen is still, and hands frames to the sink. Runs on
//! its own thread under MMCSS ("Capture"); audio has its own thread.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

use super::audio::{self, AudioCapture};
use super::convert::{Converter, Rotation};
use super::dda::DdaSource;
use super::device::{gpu, Gpu};
use super::geometry::system_interval;
use super::targets::{self, Resolved};
use super::texture::{texture_desc, Surface, SurfaceFormat, TexturePool};
use super::thread::{start_thread, Signal, WAKE_STOP};
use super::wgc::{self, WgcSource};
use crate::pacer::Pacer;
use crate::{
    fit_within, now_us, AudioSink, CaptureConfig, Capturer, Frame, FrameSink, Result, SizeBudget,
    StreamError, RESIZE_SETTLE,
};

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
    fn native_size(&self) -> (u32, u32);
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

    let (thread_config, thread_shared) = (config.clone(), shared.clone());
    let (thread, ()) = start_thread(
        "flux-capture",
        "capture",
        "Capture",
        move || {
            Ok((
                Session::open(&gpu, &target, &thread_config, thread_shared)?,
                (),
            ))
        },
        move |session: Session| session.run(frames),
    )?;
    let mut capturer = WinCapturer {
        shared,
        thread: Some(thread),
        audio: None,
    };
    if let (true, Some(sink)) = (config.audio, audio_sink) {
        match audio::start(audio_pid, sink) {
            Ok(a) => capturer.audio = Some(a),
            Err(e) => log::warn!("stream audio unavailable: {e}"),
        }
    }
    Ok(Box::new(capturer))
}

/// Everything the capture thread owns.
struct Session {
    shared: Arc<Shared>,
    gpu: Arc<Gpu>,
    source: Box<dyn Source>,
    converter: Option<Converter>,
    pool: Arc<TexturePool>,
    out_size: (u32, u32),
    /// What the stream may be, for the source's shape now (`fit_within`).
    budget: Option<SizeBudget>,
    /// A new size seen, and since when: followed once it has held `RESIZE_SETTLE`.
    resize_to: Option<((u32, u32), Instant)>,
    fps: u32,
    /// The display's rate is the most the source produces; below it frames are thinned out.
    thin: bool,
}

impl Session {
    fn open(
        gpu: &Arc<Gpu>,
        target: &Resolved,
        config: &CaptureConfig,
        shared: Arc<Shared>,
    ) -> Result<Self> {
        let refresh = target.info().refresh_hz.max(1);
        let fps = config.fps.unwrap_or(refresh).clamp(1, refresh);
        let thin = fps < refresh;
        let min_interval = Some(system_interval(refresh));

        // Windows.Graphics.Capture; for a monitor where it's missing or fails (not refused: so
        // would Desktop Duplication be), Desktop Duplication.
        let tried = match target {
            Resolved::Monitor { .. } if !wgc::supported() => None,
            _ => Some(WgcSource::open(
                gpu,
                target,
                config.cursor,
                min_interval,
                shared.signal.clone(),
            )),
        };
        let source: Box<dyn Source> = match (tried, target) {
            (Some(Ok(s)), _) => Box::new(s),
            (Some(Err(e @ StreamError::PermissionDenied)), _)
            | (Some(Err(e)), Resolved::Window { .. }) => return Err(e),
            (failed, Resolved::Monitor { device, .. }) => {
                if let Some(Err(e)) = failed {
                    log::warn!("Windows.Graphics.Capture failed ({e}); Desktop Duplication");
                }
                Box::new(DdaSource::open(gpu, device, config.cursor)?)
            }
            (None, Resolved::Window { .. }) => unreachable!("WGC is tried for every window"),
        };

        let out_size = fit_within(source.native_size(), config.budget);
        let pool = TexturePool::new(gpu, out_size, POOL_SIZE)?;
        Ok(Self {
            shared,
            gpu: gpu.clone(),
            source,
            converter: None,
            pool,
            out_size,
            budget: config.budget,
            resize_to: None,
            fps,
            thin,
        })
    }

    /// Every frame the source produces is converted at once (releasing the source's buffer).
    /// Below the display's rate a new frame goes out as it comes unless it comes too early for
    /// the frame rate (`Pacer`); then it is held as `pending`, and goes out a little over a frame
    /// later unless a newer one replaces it first. So the last change on screen always reaches
    /// the stream, however short the burst that made it, and frames from a source already at the
    /// frame rate never wait on a timer.
    fn run(mut self, mut sink: FrameSink) {
        let mut pacer = Pacer::new(self.fps);
        // A frame too early for the frame rate: its surface, timestamp, and when it goes anyway.
        let mut pending: Option<(Surface, i64, i64)> = None;
        let mut last: Option<Surface> = None;
        let mut last_sent = Instant::now();
        // Timestamps handed to the sink only ever increase (a repeat is stamped with the time it
        // is sent; a late-delivered frame may carry an earlier presentation time).
        let mut last_ts = i64::MIN;

        while !self.shared.stop.load(Ordering::SeqCst) {
            let mut wait = if last.is_some() {
                REPEAT_INTERVAL.saturating_sub(last_sent.elapsed())
            } else {
                Duration::from_millis(100)
            };
            if let Some((_, _, until)) = &pending {
                let until_due = u64::try_from(until - now_us()).unwrap_or(0);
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
            // A window that changed size (the source's buffers follow it): frames from now on at
            // the budget's size for its new shape. Fitting the new shape into the size the stream
            // started at gave bars (a window made 16:9 after it started square stayed a square).
            // A window being dragged passes through many sizes: each followed would be a new
            // encoder session and a keyframe, so a size is followed once it holds.
            let want = fit_within(self.source.native_size(), self.budget);
            let settled = match self.resize_to {
                _ if want == self.out_size => {
                    self.resize_to = None;
                    false
                }
                Some((seen, since)) if seen == want => since.elapsed() >= RESIZE_SETTLE,
                _ => {
                    self.resize_to = Some((want, Instant::now()));
                    false
                }
            };
            if settled {
                self.resize_to = None;
                match TexturePool::new(&self.gpu, want, POOL_SIZE) {
                    Ok(pool) => {
                        log::info!(
                            "screen capture: the target changed size; frames at {}x{} (were {}x{})",
                            want.0,
                            want.1,
                            self.out_size.0,
                            self.out_size.1
                        );
                        self.pool = pool;
                        self.out_size = want;
                        self.converter = None;
                        // Held and repeated frames are of the old size.
                        pending = None;
                        last = None;
                        converted = None;
                    }
                    Err(e) => {
                        log::warn!("screen capture: no textures at {}x{}: {e}", want.0, want.1)
                    }
                }
            }
            let (width, height) = self.out_size;
            let now = now_us();
            // A newer frame replaces a held one (which is left out to hold the frame rate). The
            // pacer goes by when frames were on screen (the system's presentation time, on whole
            // refreshes), not by when this thread got them: arrival jitter at an even 2:1 (120
            // changes a second into 60) picked frames 8, 17 and 25 ms apart.
            let out = match converted {
                Some((surface, ts)) if !self.thin || pacer.ready(ts.min(now)) => {
                    pending = None;
                    Some((surface, ts, ts.min(now)))
                }
                Some((surface, ts)) => {
                    pending = Some((surface, ts, pacer.held_until(now)));
                    None
                }
                None => match pending.take() {
                    Some((surface, ts, until)) if now >= until => Some((surface, ts, now)),
                    held => {
                        pending = held;
                        None
                    }
                },
            };
            if let Some((surface, ts, paced_at)) = out {
                if self.thin {
                    pacer.sent(paced_at);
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
