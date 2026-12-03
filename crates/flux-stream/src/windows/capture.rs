//! The capture thread: pulls frames from Windows.Graphics.Capture (or Desktop Duplication),
//! converts and scales them on the GPU into pooled NV12 (or BGRA) textures, holds the frame
//! rate, repeats the last frame at a low rate while the screen is still, and hands frames to the
//! sink. Runs on its own thread under MMCSS ("Capture"); audio has its own thread.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

use super::audio::{self, AudioCapture};
use super::convert::{Converter, Rotation};
use super::dda::DdaSource;
use super::device::{gpu, Gpu};
use super::geometry::output_size;
use super::targets::{self, Resolved};
use super::texture::{texture_desc, Surface, SurfaceFormat, TexturePool};
use super::thread::{Com, Mmcss, Signal, WAKE_STOP};
use super::wgc::{self, WgcSource};
use crate::{
    now_us, AudioSink, CaptureConfig, CaptureStats, Capturer, Frame, FrameSink, Result, StreamError,
};

/// Windows-specific capture settings beyond [`CaptureConfig`].
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureOptions {
    /// What the frames are converted to. NV12 (default) is what every hardware encoder takes.
    pub format: SurfaceFormat,
    /// While nothing on screen changes, the last frame is sent again this often ("zero hertz")
    /// so viewers who join, or lose packets, get a picture.
    pub repeat_interval: Duration,
    /// Use Desktop Duplication even where Windows.Graphics.Capture works (monitors only; for
    /// testing the fallback).
    pub force_desktop_duplication: bool,
}

impl Default for CaptureOptions {
    fn default() -> Self {
        Self {
            format: SurfaceFormat::Nv12,
            repeat_interval: Duration::from_millis(200),
            force_desktop_duplication: false,
        }
    }
}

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
    stats: Arc<Mutex<CaptureStats>>,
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

    fn stats(&self) -> CaptureStats {
        self.shared
            .stats
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

impl Drop for WinCapturer {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) fn start(
    config: &CaptureConfig,
    options: &CaptureOptions,
    frames: FrameSink,
    audio_sink: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    let target = targets::resolve(&config.target_id)?;
    let gpu = gpu()?;
    let shared = Arc::new(Shared {
        stop: AtomicBool::new(false),
        signal: Arc::new(Signal::default()),
        stats: Arc::new(Mutex::new(CaptureStats::default())),
    });

    // Audio target: a window's own process tree; for a display, everything but Flux.
    let audio_pid = match &target {
        Resolved::Window { pid, .. } => Some(*pid),
        Resolved::Monitor { .. } => None,
    };

    let want_audio = config.audio;
    let (ready_tx, ready_rx) = mpsc::channel::<Result<()>>();
    let config = config.clone();
    let options = options.clone();
    let thread_shared = shared.clone();
    let thread = std::thread::Builder::new()
        .name("flux-capture".into())
        .spawn(move || {
            let _com = Com::init();
            let _mmcss = Mmcss::join("Capture");
            match Session::open(&gpu, &target, &config, &options, &thread_shared) {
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
        shared: shared.clone(),
        thread: Some(thread),
        audio: None,
    };
    if let (true, Some(sink)) = (want_audio, audio_sink) {
        match audio::start(audio_pid, sink, shared.stats.clone()) {
            Ok(a) => capturer.audio = Some(a),
            Err(e) => push_note(&shared.stats, format!("audio: unavailable ({e})")),
        }
    }
    Ok(Box::new(capturer))
}

fn push_note(stats: &Mutex<CaptureStats>, note: String) {
    let mut s = stats.lock().unwrap_or_else(PoisonError::into_inner);
    if !s.notes.contains(&note) {
        s.notes.push(note);
    }
}

/// Everything the capture thread owns.
struct Session {
    gpu: Arc<Gpu>,
    source: Box<dyn Source>,
    converter: Option<Converter>,
    pool: Arc<TexturePool>,
    format: SurfaceFormat,
    out_size: (u32, u32),
    fps: u32,
    /// The display's rate is the most the source produces; below it frames are thinned out.
    thin: bool,
    repeat_interval: Duration,
}

impl Session {
    fn open(
        gpu: &Arc<Gpu>,
        target: &Resolved,
        config: &CaptureConfig,
        options: &CaptureOptions,
        shared: &Shared,
    ) -> Result<Self> {
        let refresh = target.info().refresh_hz.max(1);
        let fps = config.fps.unwrap_or(refresh).clamp(1, refresh);
        let thin = fps < refresh;
        let min_interval = thin.then(|| Duration::from_secs_f64(1.0 / f64::from(fps)));
        let mut notes = Vec::new();

        let use_dda = matches!(target, Resolved::Monitor { .. })
            && (options.force_desktop_duplication || !wgc::supported());
        let (source, native): (Box<dyn Source>, (u32, u32)) = if use_dda {
            let Resolved::Monitor { device, .. } = target else {
                unreachable!()
            };
            let s = DdaSource::open(gpu, device, config.cursor, &mut notes)?;
            let size = s.native_size();
            (Box::new(s), size)
        } else {
            match WgcSource::open(
                gpu,
                target,
                config.cursor,
                min_interval,
                shared.signal.clone(),
                &mut notes,
            ) {
                Ok(s) => {
                    let size = s.native_size();
                    (Box::new(s), size)
                }
                // WGC present but failing for a monitor: Desktop Duplication can still do it.
                Err(e) if !matches!(e, StreamError::PermissionDenied) => match target {
                    Resolved::Monitor { device, .. } => {
                        notes.push(format!("capture: Windows.Graphics.Capture failed ({e})"));
                        let s = DdaSource::open(gpu, device, config.cursor, &mut notes)?;
                        let size = s.native_size();
                        (Box::new(s), size)
                    }
                    Resolved::Window { .. } => return Err(e),
                },
                Err(e) => return Err(e),
            }
        };

        let out_size = output_size(native, config.max_size);
        let pool = TexturePool::new(gpu, out_size, options.format, POOL_SIZE)?;
        notes.push(format!(
            "capture: {}x{} -> {}x{} {:?} at up to {fps} fps on {}",
            native.0, native.1, out_size.0, out_size.1, options.format, gpu.adapter_name
        ));
        for note in notes {
            push_note(&shared.stats, note);
        }
        Ok(Self {
            gpu: gpu.clone(),
            source,
            converter: None,
            pool,
            format: options.format,
            out_size,
            fps,
            thin,
            repeat_interval: options.repeat_interval.max(Duration::from_millis(10)),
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
        let stats = shared.stats.clone();
        let (width, height) = self.out_size;

        while !shared.stop.load(Ordering::SeqCst) {
            let mut wait = if last.is_some() {
                self.repeat_interval.saturating_sub(last_sent.elapsed())
            } else {
                Duration::from_millis(100)
            };
            if let (Some(_), Some(due)) = (&pending, next_due_us) {
                let until_due = u64::try_from(due - now_us()).unwrap_or(0);
                wait = wait.min(Duration::from_micros(until_due));
            }
            let wait = wait.max(Duration::from_millis(1));

            let mut converted: Option<(Surface, i64)> = None;
            let mut failure: Option<StreamError> = None;
            let next = {
                let gpu = &self.gpu;
                let pool = &self.pool;
                let converter = &mut self.converter;
                let (format, out_size, fps) = (self.format, self.out_size, self.fps);
                let mut deliver = |frame: SourceFrame<'_>| match convert(
                    gpu, pool, converter, &frame, format, out_size, fps,
                ) {
                    Ok(Some(surface)) => converted = Some((surface, frame.timestamp_us)),
                    Ok(None) => {
                        failure = Some(StreamError::Platform("frame pool exhausted".into()))
                    }
                    Err(e) => failure = Some(e),
                };
                self.source.next(wait, &mut deliver)
            };

            let mut s = stats.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(e) = failure {
                s.frames_dropped += 1;
                let note = format!("capture: dropped a frame ({e})");
                if !s.notes.contains(&note) {
                    s.notes.push(note);
                }
            }
            match next {
                Ok(Next::Frame | Next::Timeout) => {}
                Ok(Next::Closed) => {
                    s.notes.push("capture: the target went away".into());
                    break;
                }
                Err(e) => {
                    s.frames_dropped += 1;
                    let note = format!("capture: {e}");
                    if !s.notes.contains(&note) {
                        s.notes.push(note);
                    }
                    if !self.gpu.alive() {
                        s.notes.push(
                            "capture: the GPU device was lost (driver reset); restart the capture"
                                .into(),
                        );
                        break;
                    }
                    drop(s);
                    // A failing source shouldn't spin.
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
            }
            if let Some(frame) = converted {
                // Superseded before its slot came: left out to hold the frame rate.
                if pending.replace(frame).is_some() {
                    s.frames_skipped += 1;
                }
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
                    s.frames_delivered += 1;
                    drop(s);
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
            if pending.is_none() && last_sent.elapsed() >= self.repeat_interval {
                if let Some(surface) = last.clone() {
                    let ts = now.max(last_ts.saturating_add(1));
                    last_ts = ts;
                    s.frames_repeated += 1;
                    drop(s);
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

/// Converts one source frame into a pooled surface. `Ok(None)` when every pooled texture is
/// still held downstream.
fn convert(
    gpu: &Arc<Gpu>,
    pool: &Arc<TexturePool>,
    converter: &mut Option<Converter>,
    frame: &SourceFrame<'_>,
    format: SurfaceFormat,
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
            format,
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
