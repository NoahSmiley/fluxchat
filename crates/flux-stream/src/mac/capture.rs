//! ScreenCaptureKit capture: displays, windows and applications at their native size (or
//! scaled on the GPU to `max_size`) and the display's refresh rate, IOSurface-backed NV12
//! frames, the system cursor, and the target's audio without Flux's own.
//!
//! ScreenCaptureKit only delivers a frame when something on screen changed. While nothing
//! does, the last frame is delivered again every [`ZERO_HERTZ_INTERVAL`] (`repeated: true`)
//! so a viewer who joins gets a picture and the encoder keeps refining a still image; a
//! keyframe request on a still screen is answered at once through
//! [`crate::Capturer::request_repeat`].

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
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
    SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoDisplayTime, SCStreamFrameInfoStatus,
    SCStreamOutput, SCStreamOutputType, SCWindow,
};

use super::cf;
use super::clock::host_ticks_to_now_us;
use super::ffi::*;
use super::surface::Surface;
use crate::{
    AudioChunk, AudioSink, CaptureConfig, CaptureTarget, Capturer, Frame, FrameSink, Result,
    StreamError, TargetKind,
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

/// The current shareable content (blocks up to 5 s for ScreenCaptureKit's answer).
fn shareable_content() -> Result<Retained<SCShareableContent>> {
    let (tx, rx) =
        mpsc::channel::<std::result::Result<SendBox<Retained<SCShareableContent>>, StreamError>>();
    let tx = Mutex::new(Some(tx));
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
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(result);
            }
        },
    );
    // SAFETY: the block lives until called (ScreenCaptureKit copies it).
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, true, &block,
        )
    };
    match rx.recv_timeout(Duration::from_secs(5)) {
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

/// The display a point (global coordinates, points) is on, else the first.
fn display_at(displays: &[DisplayInfo], x: f64, y: f64) -> Option<&DisplayInfo> {
    displays
        .iter()
        .find(|d| {
            x >= d.frame.0
                && x < d.frame.0 + d.frame.2
                && y >= d.frame.1
                && y < d.frame.1 + d.frame.3
        })
        .or_else(|| displays.first())
}

pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    let content = shareable_content()?;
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
            let d = display_at(
                &displays,
                frame.origin.x + frame.size.width / 2.0,
                frame.origin.y + frame.size.height / 2.0,
            );
            let (scale, hz) = d.map_or((2.0, 60), |d| (d.scale, d.refresh_hz));
            out.push(CaptureTarget {
                id: format!("window:{}", w.windowID()),
                kind: TargetKind::Window,
                name: title,
                app_name: Some(app_name.clone()),
                width: even(frame.size.width * scale),
                height: even(frame.size.height * scale),
                refresh_hz: hz,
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

/// Fits `(w, h)` inside `max` keeping the aspect ratio; even dimensions (4:2:0).
pub(crate) fn fit(w: u32, h: u32, max: Option<(u32, u32)>) -> (u32, u32) {
    let Some((mw, mh)) = max else {
        return ((w & !1).max(2), (h & !1).max(2));
    };
    let s = (mw as f64 / w as f64).min(mh as f64 / h as f64).min(1.0);
    (even(w as f64 * s), even(h as f64 * s))
}

/// What the capture callbacks share with the repeat thread and the capturer.
struct Shared {
    frames: Mutex<FrameSink>,
    audio: Mutex<Option<AudioSink>>,
    /// The last new frame, for zero-hertz repeats.
    last: Mutex<Option<Surface>>,
    /// When a frame (new or repeated) was last delivered, on `now_us`.
    last_delivery_us: AtomicI64,
    repeat: Mutex<bool>,
    wake: Condvar,
    stopped: AtomicBool,
    new_frames: AtomicU64,
    repeats: AtomicU64,
    error: Mutex<Option<String>>,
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
            *self.last.lock().unwrap() = Some(surface.clone());
            self.new_frames.fetch_add(1, Ordering::Relaxed);
            self.deliver(surface, ts, false);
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
            let msg = error.localizedDescription().to_string();
            log::warn!("screen capture stopped: {msg}");
            *self.ivars().error.lock().unwrap() = Some(msg);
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
    let tx = Mutex::new(Some(tx));
    let what_owned = what.to_string();
    let block = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: a valid NSError or null.
        let e = unsafe { error.as_ref() }.map(|e| platform_error(&what_owned, e));
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(e);
        }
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
        self.shared.wake.notify_all();
        let stream = &self.stream.0;
        // SAFETY: stopping a started stream.
        if let Err(e) = wait_completion("stopping capture", |b| unsafe {
            stream.stopCaptureWithCompletionHandler(Some(b))
        }) {
            log::debug!("{e}");
        }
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
        let idle = crate::now_us() - shared.last_delivery_us.load(Ordering::Relaxed);
        if *asked || idle >= interval_us {
            *asked = false;
            let last = shared.last.lock().unwrap().clone();
            if let Some(s) = last {
                drop(asked);
                shared.repeats.fetch_add(1, Ordering::Relaxed);
                shared.deliver(s, crate::now_us(), true);
                asked = shared.repeat.lock().unwrap();
                continue;
            }
        }
        let wait = Duration::from_micros((interval_us - idle).clamp(1_000, interval_us) as u64);
        asked = shared.wake.wait_timeout(asked, wait).unwrap().0;
    }
}

enum Target {
    Display(Retained<SCDisplay>),
    Window(Retained<SCWindow>),
    App(Retained<SCDisplay>, Retained<SCRunningApplication>),
}

pub fn start_capture(
    config: &CaptureConfig,
    frames: FrameSink,
    audio: Option<AudioSink>,
) -> Result<Box<dyn Capturer>> {
    let content = shareable_content()?;
    let (kind, id) = config
        .target_id
        .split_once(':')
        .ok_or_else(|| StreamError::TargetNotFound(config.target_id.clone()))?;
    let not_found = || StreamError::TargetNotFound(config.target_id.clone());
    // SAFETY: property reads and initializers on objects ScreenCaptureKit handed us.
    let (filter, native, refresh) = unsafe {
        let displays: Vec<Retained<SCDisplay>> = content.displays().iter().collect();
        let infos: Vec<DisplayInfo> = displays.iter().map(|d| display_info(d)).collect();
        let main = CGMainDisplayID();
        let main_index = infos.iter().position(|d| d.id == main).unwrap_or(0);
        let target = match kind {
            "display" => {
                let want: u32 = id.parse().map_err(|_| not_found())?;
                let i = infos
                    .iter()
                    .position(|d| d.id == want)
                    .ok_or_else(not_found)?;
                Target::Display(displays[i].clone())
            }
            "window" => {
                let want: u32 = id.parse().map_err(|_| not_found())?;
                let w = content
                    .windows()
                    .iter()
                    .find(|w| w.windowID() == want)
                    .ok_or_else(not_found)?;
                Target::Window(w)
            }
            "app" => {
                let pid: i32 = id.parse().map_err(|_| not_found())?;
                let app = content
                    .applications()
                    .iter()
                    .find(|a| a.processID() == pid)
                    .ok_or_else(not_found)?;
                let d = displays.get(main_index).ok_or_else(not_found)?.clone();
                Target::App(d, app)
            }
            _ => return Err(not_found()),
        };
        match target {
            Target::Display(d) => {
                let info = display_info(&d);
                let filter = SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    &d,
                    &NSArray::new(),
                );
                (filter, (info.pixel_w, info.pixel_h), info.refresh_hz)
            }
            Target::Window(w) => {
                let f = w.frame();
                let info = display_at(
                    &infos,
                    f.origin.x + f.size.width / 2.0,
                    f.origin.y + f.size.height / 2.0,
                );
                let (scale, hz) = info.map_or((2.0, 60), |d| (d.scale, d.refresh_hz));
                let filter =
                    SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &w);
                (
                    filter,
                    (even(f.size.width * scale), even(f.size.height * scale)),
                    hz,
                )
            }
            Target::App(d, app) => {
                let info = display_info(&d);
                let apps = NSArray::from_retained_slice(&[app]);
                let filter =
                    SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
                        SCContentFilter::alloc(),
                        &d,
                        &apps,
                        &NSArray::new(),
                    );
                (filter, (info.pixel_w, info.pixel_h), info.refresh_hz)
            }
        }
    };
    let (width, height) = fit(native.0, native.1, config.max_size);
    let fps = config.fps.unwrap_or(refresh).clamp(1, 240);
    let want_audio = config.audio && audio.is_some();

    // SAFETY: setters on a fresh configuration object.
    let sc_config = unsafe {
        let c = SCStreamConfiguration::new();
        c.setWidth(width as usize);
        c.setHeight(height as usize);
        c.setMinimumFrameInterval(ObjcCMTime {
            value: 1,
            timescale: fps as i32,
            flags: CMTimeFlags::Valid,
            epoch: 0,
        });
        c.setPixelFormat(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
        c.setShowsCursor(config.cursor);
        // Frames held by the encoder and the zero-hertz repeat come out of this pool.
        c.setQueueDepth(8);
        c.setScalesToFit(true);
        c.setPreservesAspectRatio(true);
        if want_audio {
            c.setCapturesAudio(true);
            c.setSampleRate(48_000);
            c.setChannelCount(2);
            c.setExcludesCurrentProcessAudio(true);
        }
        c
    };

    let shared = Arc::new(Shared {
        frames: Mutex::new(frames),
        audio: Mutex::new(if want_audio { audio } else { None }),
        last: Mutex::new(None),
        last_delivery_us: AtomicI64::new(crate::now_us()),
        repeat: Mutex::new(false),
        wake: Condvar::new(),
        stopped: AtomicBool::new(false),
        new_frames: AtomicU64::new(0),
        repeats: AtomicU64::new(0),
        error: Mutex::new(None),
    });
    let output = StreamOutput::new(shared.clone());
    let video_queue = DispatchQueue::new(
        "flux.stream.capture",
        Some(&DispatchQueueAttr::with_qos_class(
            DispatchQueueAttr::SERIAL,
            DispatchQoS::UserInteractive,
            0,
        )),
    );
    let audio_queue = DispatchQueue::new(
        "flux.stream.audio",
        Some(&DispatchQueueAttr::with_qos_class(
            DispatchQueueAttr::SERIAL,
            DispatchQoS::UserInteractive,
            0,
        )),
    );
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
    log::info!(
        "screen capture: {} at {width}x{height}, up to {fps} fps{}",
        config.target_id,
        if want_audio { ", with audio" } else { "" }
    );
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
    use super::fit;

    #[test]
    fn fits_inside_the_limit_with_even_sizes() {
        assert_eq!(fit(3456, 2234, None), (3456, 2234));
        assert_eq!(fit(3456, 2234, Some((2560, 1440))), (2228, 1440));
        assert_eq!(fit(1920, 1080, Some((2560, 1440))), (1920, 1080));
        assert_eq!(fit(1001, 777, None), (1000, 776));
    }
}
