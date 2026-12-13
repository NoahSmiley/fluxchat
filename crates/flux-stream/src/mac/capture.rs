//! ScreenCaptureKit capture: displays, windows and applications at their native size (or
//! scaled on the GPU to `max_size`) and the display's refresh rate, IOSurface-backed NV12
//! frames, the system cursor, and the target's audio without Flux's own.
//!
//! ScreenCaptureKit only delivers a frame when something on screen changed. While nothing
//! does, the last frame is delivered again every [`ZERO_HERTZ_INTERVAL`] (`repeated: true`)
//! so a viewer who joins gets a picture and the encoder keeps refining a still image; a
//! keyframe request on a still screen is answered at once through
//! [`crate::Capturer::request_repeat`].

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::Duration;

use block2::RcBlock;
use dispatch2::{DispatchQoS, DispatchQueue, DispatchQueueAttr, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_core_media::{CMSampleBuffer, CMTime as ObjcCMTime, CMTimeFlags};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCFrameStatus, SCRunningApplication, SCShareableContent, SCStream,
    SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoContentRect,
    SCStreamFrameInfoContentScale, SCStreamFrameInfoDisplayTime, SCStreamFrameInfoScaleFactor,
    SCStreamFrameInfoStatus, SCStreamOutput, SCStreamOutputType, SCWindow,
};

use super::cf;
use super::ffi::*;
use super::surface::Surface;
use crate::clock::host_ticks_to_now_us;
use crate::pacer::Pacer;
use crate::{
    fit_within, AudioChunk, AudioSink, CaptureConfig, CaptureTarget, Capturer, Frame, FrameSink,
    Result, SizeBudget, StreamError, TargetKind,
};

/// How often a still screen's last frame is sent again.
pub const ZERO_HERTZ_INTERVAL: Duration = Duration::from_millis(200);

/// ScreenCaptureKit's "the user declined" (SCStreamErrorUserDeclined).
const SC_USER_DECLINED: isize = -3801;

/// Objective-C objects that are immutable or internally synchronized, moved across threads.
struct SendBox<T>(T);
// SAFETY: used only for SCShareableContent (an immutable snapshot) and SCStream (whose
// start/stop/update calls are documented as callable from any thread).
unsafe impl<T> Send for SendBox<T> {}

fn platform_error(what: &str, e: &NSError) -> StreamError {
    if e.code() == SC_USER_DECLINED {
        return StreamError::PermissionDenied;
    }
    StreamError::Platform(format!("{what}: {}", e.localizedDescription()))
}

/// The current shareable content (blocks up to `timeout` for ScreenCaptureKit's answer).
pub(super) fn shareable_content(timeout: Duration) -> Result<Retained<SCShareableContent>> {
    let (tx, rx) =
        mpsc::channel::<std::result::Result<SendBox<Retained<SCShareableContent>>, StreamError>>();
    let block = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            // SAFETY: ScreenCaptureKit passes a valid object or null for each.
            let result = unsafe {
                match (Retained::retain(content), error.as_ref()) {
                    (Some(c), _) => Ok(SendBox(c)),
                    (None, Some(e)) => Err(platform_error("listing shareable content", e)),
                    (None, None) => Err(StreamError::Platform("no shareable content".into())),
                }
            };
            let _ = tx.send(result);
        },
    );
    // SAFETY: the block lives until called (ScreenCaptureKit copies it).
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, true, &block,
        )
    };
    match rx.recv_timeout(timeout) {
        Ok(r) => r.map(|b| b.0),
        Err(_) => Err(StreamError::Platform(
            "ScreenCaptureKit did not list the shareable content".into(),
        )),
    }
}

struct DisplayInfo {
    id: u32,
    pixel_w: u32,
    pixel_h: u32,
    refresh_hz: u32,
    /// Pixels per point.
    scale: f64,
    /// Bounds in points (global coordinates).
    frame: (f64, f64, f64, f64),
}

fn display_info(d: &SCDisplay) -> DisplayInfo {
    // SAFETY: plain property reads on a valid SCDisplay; CoreGraphics display mode calls.
    unsafe {
        let id = d.displayID();
        let (pw, ph) = (d.width() as f64, d.height() as f64);
        let mode = CGDisplayCopyDisplayMode(id);
        let (mut w, mut h, mut hz) = (pw as u32, ph as u32, 0.0);
        if !mode.is_null() {
            w = CGDisplayModeGetPixelWidth(mode) as u32;
            h = CGDisplayModeGetPixelHeight(mode) as u32;
            hz = CGDisplayModeGetRefreshRate(mode);
            CGDisplayModeRelease(mode);
        }
        let f = d.frame();
        DisplayInfo {
            id,
            pixel_w: w,
            pixel_h: h,
            // Built-in panels report 0; ProMotion ones report 120.
            refresh_hz: if hz >= 1.0 { hz.round() as u32 } else { 60 },
            scale: if pw > 0.0 { w as f64 / pw } else { 2.0 },
            frame: (f.origin.x, f.origin.y, f.size.width, f.size.height),
        }
    }
}

fn even(v: f64) -> u32 {
    ((v.round() as u32) & !1).max(2)
}

/// A window's size in pixels and its refresh rate: those of the display its centre is on (else
/// the first).
fn window_pixels(w: &SCWindow, displays: &[DisplayInfo]) -> (u32, u32, u32) {
    // SAFETY: a property read on a window ScreenCaptureKit handed us.
    let f = unsafe { w.frame() };
    let (x, y) = (
        f.origin.x + f.size.width / 2.0,
        f.origin.y + f.size.height / 2.0,
    );
    let (scale, hz) = displays
        .iter()
        .find(|d| {
            x >= d.frame.0
                && x < d.frame.0 + d.frame.2
                && y >= d.frame.1
                && y < d.frame.1 + d.frame.3
        })
        .or_else(|| displays.first())
        .map_or((2.0, 60), |d| (d.scale, d.refresh_hz));
    (even(f.size.width * scale), even(f.size.height * scale), hz)
}

pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    let content = shareable_content(Duration::from_secs(5))?;
    let me = std::process::id() as i32;
    let mut out = Vec::new();
    // SAFETY: property reads on objects ScreenCaptureKit handed us.
    unsafe {
        let displays: Vec<DisplayInfo> = content
            .displays()
            .iter()
            .map(|d| display_info(&d))
            .collect();
        let main = CGMainDisplayID();
        let mut external = 0;
        for d in &displays {
            let name = if CGDisplayIsBuiltin(d.id) != 0 {
                "Built-in Display".to_string()
            } else if d.id == main {
                "Main Display".to_string()
            } else {
                external += 1;
                format!("Display {external}")
            };
            out.push(CaptureTarget {
                id: format!("display:{}", d.id),
                kind: TargetKind::Display,
                name,
                app_name: None,
                width: d.pixel_w,
                height: d.pixel_h,
                refresh_hz: d.refresh_hz,
            });
        }
        let mut apps: Vec<(i32, String)> = Vec::new();
        for w in content.windows().iter() {
            let Some(app) = w.owningApplication() else {
                continue;
            };
            let pid = app.processID();
            let frame = w.frame();
            if pid == me || w.windowLayer() != 0 || !w.isOnScreen() {
                continue;
            }
            if frame.size.width < 64.0 || frame.size.height < 64.0 {
                continue;
            }
            let app_name = app.applicationName().to_string();
            let title = w.title().map(|t| t.to_string()).unwrap_or_default();
            if title.is_empty() {
                continue;
            }
            let (width, height, refresh_hz) = window_pixels(&w, &displays);
            out.push(CaptureTarget {
                id: format!("window:{}", w.windowID()),
                kind: TargetKind::Window,
                name: title,
                app_name: Some(app_name.clone()),
                width,
                height,
                refresh_hz,
            });
            if !apps.iter().any(|(p, _)| *p == pid) {
                apps.push((pid, app_name));
            }
        }
        let main_display = displays.iter().find(|d| d.id == main).or(displays.first());
        for (pid, name) in apps {
            out.push(CaptureTarget {
                id: format!("app:{pid}"),
                kind: TargetKind::Application,
                name,
                app_name: None,
                width: main_display.map_or(1920, |d| d.pixel_w),
                height: main_display.map_or(1080, |d| d.pixel_h),
                refresh_hz: main_display.map_or(60, |d| d.refresh_hz),
            });
        }
    }
    Ok(out)
}

/// Frames below the display's rate: the pacer, and a frame that came too early for it (its
/// surface, timestamp, and when it goes if nothing newer replaces it).
struct Pacing {
    pacer: Pacer,
    pending: Option<(Surface, i64, i64)>,
}

/// Following the target's size (a window resized): ScreenCaptureKit scales a resized window into
/// the frame size it was started with, keeping its shape, so a window that changes shape came out
/// with bars at the old size (a window made 16:9 after it started square stayed a square). The
/// stream is reconfigured to the budget's size for the new shape instead.
struct Resize {
    budget: Option<SizeBudget>,
    /// The size frames come at, and the one asked for (until frames come at it).
    size: (u32, u32),
    asked: Option<(u32, u32)>,
    /// A new size seen, and since when (on `now_us`): followed once it has held
    /// [`crate::RESIZE_SETTLE`].
    seen: Option<((u32, u32), i64)>,
    /// The running stream (cleared at stop: it holds the output that holds this).
    stream: Option<SendBox<Retained<SCStream>>>,
    settings: StreamSettings,
}

/// The stream configuration's settings other than its size.
#[derive(Clone, Copy)]
struct StreamSettings {
    interval_rate: u32,
    cursor: bool,
    audio: bool,
}

/// A configuration for frames of `width` x `height`.
fn stream_config(width: u32, height: u32, s: StreamSettings) -> Retained<SCStreamConfiguration> {
    // SAFETY: setters on a fresh configuration object.
    unsafe {
        let c = SCStreamConfiguration::new();
        c.setWidth(width as usize);
        c.setHeight(height as usize);
        c.setMinimumFrameInterval(ObjcCMTime {
            value: 1,
            timescale: s.interval_rate as i32,
            flags: CMTimeFlags::Valid,
            epoch: 0,
        });
        c.setPixelFormat(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
        c.setShowsCursor(s.cursor);
        // Frames held by the encoder and the zero-hertz repeat come out of this pool.
        c.setQueueDepth(8);
        c.setScalesToFit(true);
        c.setPreservesAspectRatio(true);
        if s.audio {
            c.setCapturesAudio(true);
            c.setSampleRate(48_000);
            c.setChannelCount(2);
            c.setExcludesCurrentProcessAudio(true);
        }
        c
    }
}

/// Whether two frame sizes are the same but for rounding.
fn same_size(a: (u32, u32), b: (u32, u32)) -> bool {
    a.0.abs_diff(b.0) <= 4 && a.1.abs_diff(b.1) <= 4
}

/// What the capture callbacks share with the repeat thread and the capturer.
struct Shared {
    resize: Mutex<Resize>,
    frames: Mutex<FrameSink>,
    audio: Mutex<Option<AudioSink>>,
    /// The last new frame, for zero-hertz repeats.
    last: Mutex<Option<Surface>>,
    /// Set when the stream's frame rate is below the display's (`crate::pacer`).
    pacing: Option<Mutex<Pacing>>,
    /// When a frame (new or repeated) was last delivered, on `now_us`.
    last_delivery_us: AtomicI64,
    repeat: Mutex<bool>,
    wake: Condvar,
    stopped: AtomicBool,
}

impl Shared {
    fn deliver(&self, surface: Surface, timestamp_us: i64, repeated: bool) {
        if self.stopped.load(Ordering::Relaxed) {
            return;
        }
        self.last_delivery_us
            .store(crate::now_us(), Ordering::Relaxed);
        let frame = Frame {
            width: surface.width(),
            height: surface.height(),
            timestamp_us,
            repeated,
            surface,
        };
        (self.frames.lock().unwrap())(frame);
    }

    fn on_video(&self, sbuf: CMSampleBufferRef) {
        // SAFETY: a valid sample buffer for the duration of the callback; the attachment
        // dictionary's keys are ScreenCaptureKit's NSString constants (toll-free CFStrings).
        unsafe {
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sbuf, 0);
            if attachments.is_null() || CFArrayGetCount(attachments) == 0 {
                return;
            }
            let info = CFArrayGetValueAtIndex(attachments, 0);
            let key = |k: &objc2_foundation::NSString| k as *const _ as CFTypeRef;
            let status = cf::get_i64(CFDictionaryGetValue(info, key(SCStreamFrameInfoStatus)));
            if status != Some(SCFrameStatus::Complete.0 as i64) {
                // Idle: nothing changed (the repeat thread covers it); the rest carry no image.
                return;
            }
            let pb = CMSampleBufferGetImageBuffer(sbuf);
            if pb.is_null() {
                return;
            }
            let display_time = cf::get_i64(CFDictionaryGetValue(
                info,
                key(SCStreamFrameInfoDisplayTime),
            ));
            let ts = match display_time {
                Some(t) if t > 0 => host_ticks_to_now_us(t as u64),
                _ => crate::now_us(),
            };
            let surface = Surface::retain(pb);
            self.follow_size(info, (surface.width(), surface.height()));
            if let Some(pacing) = &self.pacing {
                // Below the display's rate: as it comes, or held for the pacer (a newer frame
                // replaces it; the repeat thread sends it when its time is up). The pacer goes by
                // when the frame was on screen, on whole refreshes, not by when this callback
                // ran: its jitter at an even 2:1 (120 changes a second into 60) picked frames 8,
                // 17 and 25 ms apart.
                let now = crate::now_us();
                let shown = ts.min(now);
                let mut p = pacing.lock().unwrap();
                if !p.pacer.ready(shown) {
                    let until = p.pacer.held_until(now);
                    p.pending = Some((surface, ts, until));
                    drop(p);
                    self.wake.notify_all();
                    return;
                }
                p.pacer.sent(shown);
                p.pending = None;
            }
            *self.last.lock().unwrap() = Some(surface.clone());
            self.deliver(surface, ts, false);
        }
    }

    /// Reconfigures the stream when the target changed shape: its size in pixels is the frame's
    /// content rectangle (points) at the display's scale over the scale the content was fitted
    /// at.
    ///
    /// # Safety
    /// `info` must be a frame's live attachment dictionary.
    unsafe fn follow_size(&self, info: CFTypeRef, frame: (u32, u32)) {
        let key = |k: &objc2_foundation::NSString| k as *const _ as CFTypeRef;
        let mut z = self.resize.lock().unwrap();
        if z.asked.is_some_and(|a| same_size(a, frame)) {
            z.size = frame;
            z.asked = None;
        }
        let rect = CFDictionaryGetValue(info, key(SCStreamFrameInfoContentRect));
        let mut r = CGRectRaw::default();
        if rect.is_null() || !CGRectMakeWithDictionaryRepresentation(rect, &mut r) {
            return;
        }
        let scale = cf::get_f64(CFDictionaryGetValue(
            info,
            key(SCStreamFrameInfoContentScale),
        ))
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
        let factor = cf::get_f64(CFDictionaryGetValue(
            info,
            key(SCStreamFrameInfoScaleFactor),
        ))
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
        if r.width < 2.0 || r.height < 2.0 {
            return;
        }
        let native = (
            (r.width * factor / scale).round() as u32,
            (r.height * factor / scale).round() as u32,
        );
        let want = fit_within(native, z.budget);
        if same_size(want, z.size) || z.asked.is_some_and(|a| same_size(a, want)) {
            z.seen = None;
            return;
        }
        // Followed once it holds (the repeat thread follows a size that held on a screen gone
        // still).
        if !z.seen.is_some_and(|(s, _)| same_size(s, want)) {
            z.seen = Some((want, crate::now_us()));
        }
        Self::follow_if_settled(&mut z, crate::now_us());
    }

    /// Reconfigures the stream for a new size that has held [`crate::RESIZE_SETTLE`].
    fn follow_if_settled(z: &mut Resize, now: i64) {
        let Some((want, since)) = z.seen else {
            return;
        };
        if now - since < crate::RESIZE_SETTLE.as_micros() as i64 {
            return;
        }
        z.seen = None;
        log::info!(
            "screen capture: the target changed shape; frames at {}x{} (were {}x{})",
            want.0,
            want.1,
            z.size.0,
            z.size.1
        );
        z.asked = Some(want);
        let config = stream_config(want.0, want.1, z.settings);
        if let Some(stream) = &z.stream {
            let done = RcBlock::new(|error: *mut NSError| {
                // SAFETY: a valid NSError or null.
                if let Some(e) = unsafe { error.as_ref() } {
                    log::warn!(
                        "screen capture: resizing failed: {}",
                        e.localizedDescription()
                    );
                }
            });
            // SAFETY: reconfiguring a started stream with a fresh configuration; ScreenCaptureKit
            // copies the block.
            unsafe {
                stream
                    .0
                    .updateConfiguration_completionHandler(&config, Some(&done));
            }
        }
    }

    /// A held frame whose time has come (`Pacing::pending`), taken and counted as sent; else how
    /// long until one is due.
    fn due_frame(&self, now: i64) -> (Option<(Surface, i64)>, Option<i64>) {
        let Some(pacing) = &self.pacing else {
            return (None, None);
        };
        let mut p = pacing.lock().unwrap();
        match p.pending.take() {
            Some((surface, ts, until)) if now >= until => {
                p.pacer.sent(now);
                (Some((surface, ts)), None)
            }
            held => {
                let wait = held.as_ref().map(|(_, _, until)| until - now);
                p.pending = held;
                (None, wait)
            }
        }
    }

    fn on_audio(&self, sbuf: CMSampleBufferRef) {
        let mut sink = self.audio.lock().unwrap();
        let Some(sink) = sink.as_mut() else {
            return;
        };
        // SAFETY: a valid audio sample buffer; the AudioBufferList points into a block
        // buffer we retain until the samples are copied out.
        unsafe {
            let desc = CMSampleBufferGetFormatDescription(sbuf);
            if desc.is_null() {
                return;
            }
            let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc);
            if asbd.is_null() {
                return;
            }
            let asbd = *asbd;
            if asbd.mFormatFlags & kAudioFormatFlagIsFloat == 0 || asbd.mBitsPerChannel != 32 {
                return;
            }
            // The list must be passed at exactly the size CoreMedia asks for.
            let mut need = 0usize;
            CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
                sbuf,
                &mut need,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
            );
            if need == 0 || need > std::mem::size_of::<AudioBufferList8>() {
                return;
            }
            let mut list: AudioBufferList8 = std::mem::zeroed();
            let mut block: CMBlockBufferRef = std::ptr::null_mut();
            let r = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
                sbuf,
                std::ptr::null_mut(),
                &mut list,
                need,
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut block,
            );
            if r != 0 {
                return;
            }
            let frames = CMSampleBufferGetNumSamples(sbuf).max(0) as usize;
            let mut samples = vec![0f32; frames * 2];
            let buffers = &list.mBuffers[..(list.mNumberBuffers as usize).min(8)];
            if asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0 {
                for (ch, b) in buffers.iter().take(2).enumerate() {
                    let src = std::slice::from_raw_parts(
                        b.mData as *const f32,
                        (b.mDataByteSize / 4) as usize,
                    );
                    for (i, s) in src.iter().take(frames).enumerate() {
                        samples[i * 2 + ch] = *s;
                    }
                }
                if buffers.len() == 1 {
                    for i in 0..frames {
                        samples[i * 2 + 1] = samples[i * 2];
                    }
                }
            } else if let Some(b) = buffers.first() {
                let chans = asbd.mChannelsPerFrame.max(1) as usize;
                let src = std::slice::from_raw_parts(
                    b.mData as *const f32,
                    (b.mDataByteSize / 4) as usize,
                );
                for i in 0..frames.min(src.len() / chans) {
                    samples[i * 2] = src[i * chans];
                    samples[i * 2 + 1] = src[i * chans + (chans > 1) as usize];
                }
            }
            if !block.is_null() {
                CFRelease(block as CFTypeRef);
            }
            let pts = CMSampleBufferGetPresentationTimeStamp(sbuf);
            let ts = if pts.flags & kCMTimeFlags_Valid != 0 {
                host_ticks_to_now_us(CMClockConvertHostTimeToSystemUnits(pts))
            } else {
                crate::now_us()
            };
            sink(AudioChunk {
                timestamp_us: ts,
                samples,
            });
        }
    }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; no Drop.
    #[unsafe(super(NSObject))]
    #[name = "FluxStreamOutput"]
    #[ivars = Arc<Shared>]
    struct StreamOutput;

    unsafe impl NSObjectProtocol for StreamOutput {}

    unsafe impl SCStreamOutput for StreamOutput {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn stream_did_output(&self, _stream: &SCStream, sample_buffer: &CMSampleBuffer, kind: SCStreamOutputType) {
            let shared = self.ivars();
            let sbuf = sample_buffer as *const CMSampleBuffer as CMSampleBufferRef;
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if kind == SCStreamOutputType::Screen {
                    shared.on_video(sbuf);
                } else if kind == SCStreamOutputType::Audio {
                    shared.on_audio(sbuf);
                }
            }));
        }
    }

    unsafe impl SCStreamDelegate for StreamOutput {
        #[unsafe(method(stream:didStopWithError:))]
        fn stream_did_stop(&self, _stream: &SCStream, error: &NSError) {
            log::warn!("screen capture stopped: {}", error.localizedDescription());
        }
    }
);

impl StreamOutput {
    fn new(shared: Arc<Shared>) -> Retained<StreamOutput> {
        let this = Self::alloc().set_ivars(shared);
        // SAFETY: NSObject's init.
        unsafe { msg_send![super(this), init] }
    }
}

/// Waits for a ScreenCaptureKit completion handler that reports an optional error.
fn wait_completion(
    what: &str,
    f: impl FnOnce(&block2::DynBlock<dyn Fn(*mut NSError)>),
) -> Result<()> {
    let (tx, rx) = mpsc::channel::<Option<StreamError>>();
    let what_owned = what.to_string();
    let block = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: a valid NSError or null.
        let e = unsafe { error.as_ref() }.map(|e| platform_error(&what_owned, e));
        let _ = tx.send(e);
    });
    f(&block);
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(None) => Ok(()),
        Ok(Some(e)) => Err(e),
        Err(_) => Err(StreamError::Platform(format!(
            "{what}: no answer from ScreenCaptureKit"
        ))),
    }
}

pub struct ScCapturer {
    stream: SendBox<Retained<SCStream>>,
    _output: SendBox<Retained<StreamOutput>>,
    _queues: SendBox<(
        DispatchRetained<DispatchQueue>,
        DispatchRetained<DispatchQueue>,
    )>,
    shared: Arc<Shared>,
    repeater: Option<std::thread::JoinHandle<()>>,
    stopped: bool,
}

impl Capturer for ScCapturer {
    fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.shared.stopped.store(true, Ordering::Relaxed);
        self.shared.resize.lock().unwrap().stream = None;
        self.shared.wake.notify_all();
        let stream = &self.stream.0;
        // SAFETY: stopping a started stream.
        let _ = wait_completion("stopping capture", |b| unsafe {
            stream.stopCaptureWithCompletionHandler(Some(b))
        });
        if let Some(t) = self.repeater.take() {
            let _ = t.join();
        }
        *self.shared.last.lock().unwrap() = None;
    }

    fn request_repeat(&mut self) {
        *self.shared.repeat.lock().unwrap() = true;
        self.shared.wake.notify_all();
    }
}

impl Drop for ScCapturer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Delivers the last frame again while the screen is still, or at once when asked.
fn repeat_loop(shared: Arc<Shared>) {
    let interval_us = ZERO_HERTZ_INTERVAL.as_micros() as i64;
    let mut asked = shared.repeat.lock().unwrap();
    loop {
        if shared.stopped.load(Ordering::Relaxed) {
            return;
        }
        // A frame the pacer held, now due: the last change before the screen went still.
        let now = crate::now_us();
        Shared::follow_if_settled(&mut shared.resize.lock().unwrap(), now);
        let (due, held_for) = shared.due_frame(now);
        if let Some((surface, ts)) = due {
            drop(asked);
            *shared.last.lock().unwrap() = Some(surface.clone());
            shared.deliver(surface, ts, false);
            asked = shared.repeat.lock().unwrap();
            continue;
        }
        let idle = now - shared.last_delivery_us.load(Ordering::Relaxed);
        if held_for.is_none() && (*asked || idle >= interval_us) {
            *asked = false;
            let last = shared.last.lock().unwrap().clone();
            if let Some(s) = last {
                drop(asked);
                shared.deliver(s, crate::now_us(), true);
                asked = shared.repeat.lock().unwrap();
                continue;
            }
        }
        let mut wait_us = (interval_us - idle).clamp(1_000, interval_us);
        if let Some(held) = held_for {
            wait_us = wait_us.min(held.max(500));
        }
        asked = shared
            .wake
            .wait_timeout(asked, Duration::from_micros(wait_us as u64))
            .unwrap()
            .0;
    }
}

/// A target id (`display:<id>`, `window:<id>`, `app:<pid>`) found in the shareable content. An
/// application is captured on the main display.
pub(super) enum Target {
    Display(Retained<SCDisplay>),
    Window(Retained<SCWindow>),
    App(Retained<SCDisplay>, Retained<SCRunningApplication>),
}

impl Target {
    pub(super) fn find(content: &SCShareableContent, id: &str) -> Option<Target> {
        let (kind, value) = id.split_once(':')?;
        // SAFETY: property reads on objects ScreenCaptureKit handed us.
        unsafe {
            let displays = content.displays();
            Some(match kind {
                "display" => {
                    let want: u32 = value.parse().ok()?;
                    Target::Display(displays.iter().find(|d| d.displayID() == want)?)
                }
                "window" => {
                    let want: u32 = value.parse().ok()?;
                    Target::Window(content.windows().iter().find(|w| w.windowID() == want)?)
                }
                "app" => {
                    let pid: i32 = value.parse().ok()?;
                    let app = content
                        .applications()
                        .iter()
                        .find(|a| a.processID() == pid)?;
                    let main = CGMainDisplayID();
                    let d = displays.iter().find(|d| d.displayID() == main);
                    Target::App(d.or_else(|| displays.iter().next())?, app)
                }
                _ => return None,
            })
        }
    }

    pub(super) fn filter(&self) -> Retained<SCContentFilter> {
        let none = NSArray::new();
        // SAFETY: initializers taking objects ScreenCaptureKit handed us.
        unsafe {
            match self {
                Target::Display(d) => SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    d,
                    &none,
                ),
                Target::Window(w) => {
                    SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), w)
                }
                Target::App(d, app) => {
                    SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
                        SCContentFilter::alloc(),
                        d,
                        &NSArray::from_retained_slice(std::slice::from_ref(app)),
                        &none,
                    )
                }
            }
        }
    }
}

pub fn start_capture(
    config: &CaptureConfig,
    frames: FrameSink,
    audio: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    let content = shareable_content(Duration::from_secs(5))?;
    let target = Target::find(&content, &config.target_id)
        .ok_or_else(|| StreamError::TargetNotFound(config.target_id.clone()))?;
    // SAFETY: property reads on objects ScreenCaptureKit handed us.
    let (native, refresh) = unsafe {
        match &target {
            Target::Display(d) | Target::App(d, _) => {
                let info = display_info(d);
                ((info.pixel_w, info.pixel_h), info.refresh_hz)
            }
            Target::Window(w) => {
                let displays: Vec<DisplayInfo> = content
                    .displays()
                    .iter()
                    .map(|d| display_info(&d))
                    .collect();
                let (width, height, hz) = window_pixels(w, &displays);
                ((width, height), hz)
            }
        }
    };
    let filter = target.filter();
    let (width, height) = fit_within(native, config.budget);
    let fps = config.fps.unwrap_or(refresh).clamp(1, 240);
    // Below the display's rate ScreenCaptureKit is asked for every refresh and the pacer picks
    // frames on the stream's rate: asked for 1/fps it skips every change that comes a little
    // early and never sends it (57.4 of 60 frames a second captured from a 60 fps pattern on a
    // 120 Hz panel; crate::pacer).
    let thin = fps < refresh;
    let interval_rate = if thin { refresh } else { fps };
    let want_audio = config.audio && audio.is_some();

    let settings = StreamSettings {
        interval_rate,
        cursor: config.cursor,
        audio: want_audio,
    };
    let sc_config = stream_config(width, height, settings);

    let shared = Arc::new(Shared {
        resize: Mutex::new(Resize {
            budget: config.budget,
            size: (width, height),
            asked: None,
            seen: None,
            stream: None,
            settings,
        }),
        frames: Mutex::new(frames),
        audio: Mutex::new(if want_audio { audio } else { None }),
        last: Mutex::new(None),
        pacing: thin.then(|| {
            Mutex::new(Pacing {
                pacer: Pacer::new(fps),
                pending: None,
            })
        }),
        last_delivery_us: AtomicI64::new(crate::now_us()),
        repeat: Mutex::new(false),
        wake: Condvar::new(),
        stopped: AtomicBool::new(false),
    });
    let output = StreamOutput::new(shared.clone());
    let queue = |label| {
        let attr = DispatchQueueAttr::with_qos_class(
            DispatchQueueAttr::SERIAL,
            DispatchQoS::UserInteractive,
            0,
        );
        DispatchQueue::new(label, Some(&attr))
    };
    let (video_queue, audio_queue) = (queue("flux.stream.capture"), queue("flux.stream.audio"));
    // SAFETY: a fresh stream with our delegate/output object, which outlives it (held by the
    // capturer); the queues are retained by the capturer as well.
    let stream = unsafe {
        let stream = SCStream::initWithFilter_configuration_delegate(
            SCStream::alloc(),
            &filter,
            &sc_config,
            Some(ProtocolObject::from_ref(&*output)),
        );
        stream
            .addStreamOutput_type_sampleHandlerQueue_error(
                ProtocolObject::from_ref(&*output),
                SCStreamOutputType::Screen,
                Some(&video_queue),
            )
            .map_err(|e| platform_error("adding the screen output", &e))?;
        if want_audio {
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    ProtocolObject::from_ref(&*output),
                    SCStreamOutputType::Audio,
                    Some(&audio_queue),
                )
                .map_err(|e| platform_error("adding the audio output", &e))?;
        }
        stream
    };
    // SAFETY: starting the stream we just built.
    wait_completion("starting capture", |b| unsafe {
        stream.startCaptureWithCompletionHandler(Some(b))
    })?;
    shared.resize.lock().unwrap().stream = Some(SendBox(stream.clone()));
    let repeat_shared = shared.clone();
    let repeater = std::thread::Builder::new()
        .name("flux-stream-zero-hz".into())
        .spawn(move || repeat_loop(repeat_shared))
        .map_err(|e| StreamError::Platform(e.to_string()))?;
    Ok(Box::new(ScCapturer {
        stream: SendBox(stream),
        _output: SendBox(output),
        _queues: SendBox((video_queue, audio_queue)),
        shared,
        repeater: Some(repeater),
        stopped: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::same_size;

    #[test]
    fn sizes_within_rounding_are_the_same() {
        assert!(same_size((1920, 1080), (1918, 1080)));
        assert!(!same_size((1920, 1080), (1440, 1080)));
        assert!(!same_size((1080, 1080), (1920, 1080)));
    }
}
