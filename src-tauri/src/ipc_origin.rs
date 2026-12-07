//! Which frames of the main window may run the app's commands (docs/ARCHITECTURE.md, "Commands
//! and permissions").
//!
//! capabilities/main.json grants the commands to the main window's local pages, and Tauri decides
//! what is local by the calling frame's origin (`Webview::on_message`, `is_local_url`): the app's
//! own pages, but also any scheme the app registers, so the Spotify SDK's frame
//! (`flux-spotify://localhost`, `http://flux-spotify.localhost` on Windows: spotify.rs) passes for
//! the window. And on Windows WebView2 runs Tauri's bridge, invoke key and all, in every frame. So
//! each command also checks the origin itself, and runs only for the app's pages:
//! `tauri://localhost` (`http(s)://tauri.localhost` on Windows) and, in development builds, the
//! dev server. A request over Tauri's IPC protocol always names its frame's origin in `Origin`
//! (Tauri refuses one without it, and judges it by that header too). A request without the header
//! came through the webview's message handler, which carries the top frame's messages only on
//! Windows (WebView2 raises `WebMessageReceived` for the top-level document) and, on macOS and
//! Linux, messages with the invoke key, which only the top frame is given.

use tauri::http::{header::ORIGIN, HeaderMap};
use tauri::ipc::Invoke;
use tauri::{Manager, Runtime, Webview};
use url::Url;

/// The app's own pages in release builds: Tauri's scheme, and its Windows form over http or https.
const APP_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// `scheme://host[:port]` of a URL with a host; any scheme, unlike `Url::origin`, which calls
/// every custom scheme's origin opaque.
fn origin_of(url: &Url) -> Option<String> {
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

/// Whether a request with these headers comes from the app's own pages. `dev`: the dev server's
/// address, which development builds load the pages from.
pub fn from_app(headers: &HeaderMap, dev: Option<&Url>) -> bool {
    let Some(origin) = headers.get(ORIGIN) else {
        return true;
    };
    let Some(origin) = origin
        .to_str()
        .ok()
        .and_then(|o| Url::parse(o).ok())
        .and_then(|o| origin_of(&o))
    else {
        return false;
    };
    APP_ORIGINS.contains(&origin.as_str()) || dev.and_then(origin_of).is_some_and(|d| d == origin)
}

/// The dev server's address in development builds (Tauri's `dev`); none in release builds.
fn dev_url<R: Runtime>(webview: &Webview<R>) -> Option<Url> {
    if cfg!(dev) {
        webview.config().build.dev_url.clone()
    } else {
        None
    }
}

/// `handler`, behind the origin check: a command asked for from any other frame is refused.
pub fn guard<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke: Invoke<R>| {
        let dev = dev_url(invoke.message.webview_ref());
        if from_app(invoke.message.headers(), dev.as_ref()) {
            return handler(invoke);
        }
        log::warn!(
            "refused {} from a frame that isn't the app's ({:?})",
            invoke.message.command(),
            invoke.message.headers().get(ORIGIN)
        );
        invoke.resolver.reject("Not allowed from this frame");
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(ORIGIN, value.parse().unwrap());
        headers
    }

    #[test]
    fn the_apps_pages_pass_on_every_platform() {
        for page in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            assert!(from_app(&origin(page), None), "{page}");
        }
        // The top frame's messages, through the webview's message handler, name no origin.
        assert!(from_app(&HeaderMap::new(), None));
    }

    #[test]
    fn the_spotify_frame_is_refused_in_both_forms() {
        // Tauri counts both as local: macOS and Linux, then Windows.
        assert!(!from_app(&origin("flux-spotify://localhost"), None));
        assert!(!from_app(&origin("http://flux-spotify.localhost"), None));
        assert!(!from_app(&origin("https://flux-spotify.localhost"), None));
    }

    #[test]
    fn other_frames_are_refused() {
        for frame in [
            "https://www.youtube-nocookie.com",
            "https://sdk.scdn.co",
            "https://open.spotify.com",
            "http://localhost:1420",
            "tauri://localhost.evil.example",
            "http://tauri.localhost.evil.example",
            "tauri://evil.example",
            "null",
            "",
        ] {
            assert!(!from_app(&origin(frame), None), "{frame}");
        }
    }

    #[test]
    fn the_dev_server_passes_only_when_the_build_loads_it() {
        let dev: Url = "http://localhost:1420".parse().unwrap();
        assert!(from_app(&origin("http://localhost:1420"), Some(&dev)));
        assert!(!from_app(&origin("http://localhost:1421"), Some(&dev)));
        assert!(!from_app(&origin("http://127.0.0.1:1420"), Some(&dev)));
        assert!(!from_app(&origin("http://localhost:1420"), None));
    }
}
