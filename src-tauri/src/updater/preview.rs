//! Debug builds only: the splash going through its steps, for looking at it.
//!
//! `FLUX_SPLASH_PREVIEW` set runs it instead of the app: the splash alone, each step for two
//! seconds, then Flux quits. Set to a folder, on macOS, each step is also saved there as a PNG of
//! the window's page as WebKit draws it (a `WKWebView` snapshot: no screen recording needed), and
//! the window is made clear and lets clicks through, so nobody at the Mac sees it. A window off
//! every screen won't do: WebKit doesn't draw it. With `FLUX_WINDOWS_AT` (mod.rs) it takes no focus
//! and shows no Dock icon either: `FLUX_SPLASH_PREVIEW=/tmp/shots FLUX_WINDOWS_AT=1700,900
//! target/debug/flux-tauri`, from a `tauri build --debug --no-bundle`. Snapshots draw an endless
//! CSS animation at its first frame.

use std::path::PathBuf;
use std::time::Duration;

use tauri::Manager;

use super::flow::Splash;
use super::splash;

/// Starts the preview when asked for; whether it did.
pub fn run(app: &tauri::App) -> bool {
    let Some(folder) = std::env::var_os("FLUX_SPLASH_PREVIEW") else {
        return false;
    };
    let folder = PathBuf::from(folder);
    app.manage(splash::Step::default());
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let version = || "0.8.4".to_string();
        let steps = [
            ("1-checking", Splash::Checking),
            (
                "2-updating-0",
                Splash::Downloading {
                    version: version(),
                    percent: Some(0),
                },
            ),
            (
                "3-updating-42",
                Splash::Downloading {
                    version: version(),
                    percent: Some(42),
                },
            ),
            (
                "4-updating-100",
                Splash::Downloading {
                    version: version(),
                    percent: Some(100),
                },
            ),
            ("5-installing", Splash::Installing { version: version() }),
            ("6-restarting", Splash::Restarting { version: version() }),
        ];
        for (name, step) in steps {
            splash::show(&handle, step);
            if let Some(window) = handle.get_webview_window(splash::LABEL) {
                if folder.is_dir() {
                    unseen(&window);
                }
                keep_drawing(&window);
            }
            // Past the card's rise and the bar's move.
            tokio::time::sleep(Duration::from_millis(1500)).await;
            if folder.is_dir() {
                if let Some(window) = handle.get_webview_window(splash::LABEL) {
                    snapshot(&window, folder.join(format!("{name}.png")));
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        handle.exit(0);
    });
    true
}

/// Saves the window's page as WebKit draws it, transparency and all.
#[cfg(target_os = "macos")]
fn snapshot(window: &tauri::WebviewWindow, path: PathBuf) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;

    let _ = window.with_webview(move |webview| {
        let web_view = webview.inner().cast::<AnyObject>();
        let done = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
            if image.is_null() {
                log::warn!("updates: no snapshot of the splash for {}", path.display());
                return;
            }
            // SAFETY: an NSImage from WebKit, turned into PNG data by AppKit's own classes.
            unsafe {
                let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
                let rep: *mut AnyObject =
                    msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
                let properties: *mut AnyObject = msg_send![class!(NSDictionary), dictionary];
                // NSBitmapImageFileTypePNG
                let png: *mut AnyObject =
                    msg_send![rep, representationUsingType: 4usize, properties: properties];
                let file = NSString::from_str(&path.to_string_lossy());
                let _: bool = msg_send![png, writeToFile: &*file, atomically: true];
            }
        });
        // SAFETY: the window's WKWebView, on the main thread; a nil configuration snapshots the
        // whole view.
        unsafe {
            let _: () = msg_send![
                web_view,
                takeSnapshotWithConfiguration: std::ptr::null_mut::<AnyObject>(),
                completionHandler: &*done
            ];
        }
    });
}

/// WebKit stops drawing a page whose window it thinks no one can see, which a window off every
/// screen is; WebKit's own switch for that (`_setWindowOcclusionDetectionEnabled:`) keeps it
/// drawing, so the snapshots show it.
#[cfg(target_os = "macos")]
fn keep_drawing(window: &tauri::WebviewWindow) {
    use objc2::runtime::{AnyObject, Bool, Sel};
    use objc2::{msg_send, sel};

    let _ = window.with_webview(|webview| {
        let web_view = webview.inner().cast::<AnyObject>();
        let switch: Sel = sel!(_setWindowOcclusionDetectionEnabled:);
        // SAFETY: the window's WKWebView, on the main thread, asked first whether it has the switch.
        unsafe {
            let has: Bool = msg_send![web_view, respondsToSelector: switch];
            if has.as_bool() {
                let _: () = msg_send![web_view, _setWindowOcclusionDetectionEnabled: Bool::NO];
            }
        }
    });
}

/// While snapshots are taken, the window is there but clear (alpha 0) and lets clicks through, so
/// nobody at the Mac sees it or can hit it. It is transparent until its page paints, so it is
/// never seen before this either.
#[cfg(target_os = "macos")]
fn unseen(window: &tauri::WebviewWindow) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    let _ = window.set_ignore_cursor_events(true);
    if let Ok(ns_window) = window.ns_window() {
        // SAFETY: the splash's NSWindow; AppKit wants it on the main thread.
        let ns_window = ns_window as usize;
        let _ = window.run_on_main_thread(move || unsafe {
            let _: () = msg_send![ns_window as *mut AnyObject, setAlphaValue: 0.0f64];
        });
    }
}

#[cfg(not(target_os = "macos"))]
fn unseen(_window: &tauri::WebviewWindow) {}

#[cfg(not(target_os = "macos"))]
fn keep_drawing(_window: &tauri::WebviewWindow) {}

#[cfg(not(target_os = "macos"))]
fn snapshot(_window: &tauri::WebviewWindow, _path: PathBuf) {}
