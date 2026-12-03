//! Still pictures of capture targets, for the desktop app's Go Live picker: ScreenCaptureKit's
//! `SCScreenshotManager` (macOS 14 and later), scaled by the system to the size asked for and
//! compressed to JPEG with ImageIO. One screenshot per target, all in flight at once.
//!
//! Targets are the ids [`super::list_targets`] hands out (`display:<id>`, `window:<id>`,
//! `app:<pid>`). Nothing here starts a stream or touches the capture pipeline.

use std::ffi::{c_char, c_void};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyClass;
use objc2::AnyThread;
use objc2_core_graphics::CGImage;
use objc2_foundation::{NSArray, NSError};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
};

use super::cf::{number_f64, Cf, Dict};
use super::ffi::*;
use crate::{Result, StreamError};

/// One target's picture.
#[derive(Debug, Clone)]
pub struct Thumbnail {
    pub id: String,
    pub width: u32,
    pub height: u32,
    /// Baseline JPEG.
    pub jpeg: Vec<u8>,
}

/// How long to wait for every screenshot together.
const TIMEOUT: Duration = Duration::from_secs(3);

/// JPEG quality: small enough for a dozen at once, sharp enough at picker size.
const QUALITY: f64 = 0.72;

/// ScreenCaptureKit's "the user declined" (SCStreamErrorUserDeclined).
const SC_USER_DECLINED: isize = -3801;

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    static kCGImageDestinationLossyCompressionQuality: CFStringRef;
    fn CGImageDestinationCreateWithData(
        data: *mut c_void,
        uti: CFStringRef,
        count: usize,
        options: CFDictionaryRef,
    ) -> *mut c_void;
    fn CGImageDestinationAddImage(dest: *mut c_void, image: CFTypeRef, properties: CFDictionaryRef);
    fn CGImageDestinationFinalize(dest: *mut c_void) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFDataCreateMutable(allocator: CFAllocatorRef, capacity: CFIndex) -> *mut c_void;
    fn CFDataGetLength(data: CFTypeRef) -> CFIndex;
    fn CFDataGetBytePtr(data: CFTypeRef) -> *const u8;
    fn CFStringCreateWithCString(
        allocator: CFAllocatorRef,
        c_str: *const c_char,
        encoding: u32,
    ) -> CFStringRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGImageGetWidth(image: CFTypeRef) -> usize;
    fn CGImageGetHeight(image: CFTypeRef) -> usize;
}

/// Whether this macOS has `SCScreenshotManager` (14.0 and later).
pub fn available() -> bool {
    AnyClass::get(c"SCScreenshotManager").is_some()
}

/// Objective-C objects handed from ScreenCaptureKit's queue to the caller's thread.
struct SendBox<T>(T);
// SAFETY: used only for SCShareableContent, an immutable snapshot.
unsafe impl<T> Send for SendBox<T> {}

fn platform_error(what: &str, e: &NSError) -> StreamError {
    if e.code() == SC_USER_DECLINED {
        return StreamError::PermissionDenied;
    }
    StreamError::Platform(format!("{what}: {}", e.localizedDescription()))
}

fn shareable_content() -> Result<Retained<SCShareableContent>> {
    type Answer = std::result::Result<SendBox<Retained<SCShareableContent>>, StreamError>;
    let (tx, rx) = mpsc::channel::<Answer>();
    let tx = Mutex::new(Some(tx));
    let block = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
        // SAFETY: ScreenCaptureKit passes a valid object or null for each.
        let answer = unsafe {
            match (Retained::retain(content), error.as_ref()) {
                (Some(c), _) => Ok(SendBox(c)),
                (None, Some(e)) => Err(platform_error("listing shareable content", e)),
                (None, None) => Err(StreamError::Platform("no shareable content".into())),
            }
        };
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(answer);
        }
    });
    // SAFETY: ScreenCaptureKit copies the block and calls it once.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, true, &block,
        )
    };
    match rx.recv_timeout(TIMEOUT) {
        Ok(answer) => answer.map(|b| b.0),
        Err(_) => Err(StreamError::Platform(
            "ScreenCaptureKit did not list the shareable content".into(),
        )),
    }
}

/// The filter for a target id and its size in points (for the aspect ratio).
fn filter_for(
    content: &SCShareableContent,
    id: &str,
) -> Option<(Retained<SCContentFilter>, f64, f64)> {
    let (kind, value) = id.split_once(':')?;
    // SAFETY: property reads and initializers on objects ScreenCaptureKit handed us.
    unsafe {
        let displays: Vec<Retained<SCDisplay>> = content.displays().iter().collect();
        let main = CGMainDisplayID();
        let main_display = displays
            .iter()
            .find(|d| d.displayID() == main)
            .or(displays.first())
            .cloned();
        match kind {
            "display" => {
                let want: u32 = value.parse().ok()?;
                let d = displays.iter().find(|d| d.displayID() == want)?;
                let filter = SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    d,
                    &NSArray::new(),
                );
                Some((filter, d.width() as f64, d.height() as f64))
            }
            "window" => {
                let want: u32 = value.parse().ok()?;
                let w = content
                    .windows()
                    .iter()
                    .find(|w| w.windowID() == want)?;
                let frame = w.frame();
                let filter =
                    SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &w);
                Some((filter, frame.size.width, frame.size.height))
            }
            "app" => {
                let pid: i32 = value.parse().ok()?;
                let app = content
                    .applications()
                    .iter()
                    .find(|a| a.processID() == pid)?;
                let d = main_display?;
                let apps = NSArray::from_retained_slice(&[app]);
                let filter =
                    SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
                        SCContentFilter::alloc(),
                        &d,
                        &apps,
                        &NSArray::new(),
                    );
                Some((filter, d.width() as f64, d.height() as f64))
            }
            _ => None,
        }
    }
}

/// Fits `w` x `h` inside `max` x `max`, keeping the aspect ratio; even sizes, at least 16.
fn fit(w: f64, h: f64, max: u32) -> (u32, u32) {
    if !(w > 0.0 && h > 0.0) {
        return (max & !1, (max * 9 / 16) & !1);
    }
    let s = (max as f64 / w).min(max as f64 / h);
    let even = |v: f64| ((v.round() as u32) & !1).max(16);
    (even(w * s), even(h * s))
}

/// A CGImage as JPEG bytes.
///
/// # Safety
/// `image` must be a live CGImage.
unsafe fn jpeg(image: CFTypeRef) -> Option<Vec<u8>> {
    let data = Cf::from_create(CFDataCreateMutable(kCFAllocatorDefault, 0) as CFTypeRef)?;
    let uti = Cf::from_create(CFStringCreateWithCString(
        kCFAllocatorDefault,
        c"public.jpeg".as_ptr(),
        kCFStringEncodingUTF8,
    ))?;
    let dest = Cf::from_create(CGImageDestinationCreateWithData(
        data.as_ptr() as *mut c_void,
        uti.as_ptr(),
        1,
        std::ptr::null(),
    ) as CFTypeRef)?;
    let quality = number_f64(QUALITY);
    let mut props = Dict::new();
    props.set(kCGImageDestinationLossyCompressionQuality, quality.as_ptr());
    CGImageDestinationAddImage(dest.as_ptr() as *mut c_void, image, props.as_ptr());
    if !CGImageDestinationFinalize(dest.as_ptr() as *mut c_void) {
        return None;
    }
    let len = CFDataGetLength(data.as_ptr()).max(0) as usize;
    let bytes = CFDataGetBytePtr(data.as_ptr());
    (!bytes.is_null() && len > 0).then(|| std::slice::from_raw_parts(bytes, len).to_vec())
}

/// Pictures of `ids` (unknown ids and failed captures are left out), each fitted inside
/// `max_size` x `max_size` pixels. Errors only when nothing can be captured at all: no Screen
/// Recording permission, or ScreenCaptureKit not answering.
pub fn thumbnails(ids: &[String], max_size: u32) -> Result<Vec<Thumbnail>> {
    if ids.is_empty() || !available() {
        return Ok(Vec::new());
    }
    // SAFETY: a plain query; it never prompts.
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err(StreamError::PermissionDenied);
    }
    let content = shareable_content()?;
    let max_size = max_size.clamp(64, 1920);
    let (tx, rx) = mpsc::channel::<Option<Thumbnail>>();
    let mut pending = 0usize;
    for id in ids {
        let Some((filter, w, h)) = filter_for(&content, id) else {
            continue;
        };
        let (width, height) = fit(w, h, max_size);
        // SAFETY: setters on a fresh configuration object.
        let config = unsafe {
            let c = SCStreamConfiguration::new();
            c.setWidth(width as usize);
            c.setHeight(height as usize);
            c.setShowsCursor(false);
            c.setScalesToFit(true);
            c.setPreservesAspectRatio(true);
            c
        };
        let tx = Mutex::new(Some(tx.clone()));
        let id = id.clone();
        let block = RcBlock::new(move |image: *mut CGImage, _error: *mut NSError| {
            let shot = (!image.is_null())
                .then(|| {
                    let image = image as CFTypeRef;
                    // SAFETY: ScreenCaptureKit hands a live CGImage for the duration of the call.
                    unsafe {
                        let (w, h) = (CGImageGetWidth(image), CGImageGetHeight(image));
                        jpeg(image).map(|jpeg| Thumbnail {
                            id: id.clone(),
                            width: w as u32,
                            height: h as u32,
                            jpeg,
                        })
                    }
                })
                .flatten();
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(shot);
            }
        });
        // SAFETY: the filter and configuration are live; ScreenCaptureKit copies the block and
        // calls it once.
        unsafe {
            SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                &filter,
                &config,
                Some(&block),
            )
        };
        pending += 1;
    }
    drop(tx);
    let deadline = Instant::now() + TIMEOUT;
    let mut out = Vec::with_capacity(pending);
    while pending > 0 {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(shot) => {
                pending -= 1;
                out.extend(shot);
            }
            Err(_) => break,
        }
    }
    // In the order asked for.
    out.sort_by_key(|t| ids.iter().position(|id| *id == t.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fits_inside_the_box_keeping_the_aspect() {
        assert_eq!(fit(3456.0, 2234.0, 480), (480, 310));
        assert_eq!(fit(800.0, 1200.0, 480), (320, 480));
        assert_eq!(fit(0.0, 0.0, 480), (480, 270));
    }

    /// Pictures of every display and a few windows (needs Screen Recording permission:
    /// `cargo test -p flux-stream thumbnails_of_real_targets -- --ignored --nocapture`).
    #[test]
    #[ignore]
    fn thumbnails_of_real_targets() {
        let targets = super::super::list_targets().expect("targets");
        let ids: Vec<String> = targets.iter().take(6).map(|t| t.id.clone()).collect();
        let started = Instant::now();
        let shots = thumbnails(&ids, 480).expect("thumbnails");
        eprintln!("{} of {} in {:?}", shots.len(), ids.len(), started.elapsed());
        for s in &shots {
            eprintln!("{} {}x{} {} bytes", s.id, s.width, s.height, s.jpeg.len());
            assert_eq!(&s.jpeg[..2], &[0xff, 0xd8]);
        }
        assert!(!shots.is_empty());
    }
}
