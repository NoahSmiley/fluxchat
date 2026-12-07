//! The Spotify Web Playback SDK's frame. The SDK is the only third-party script Flux runs, so it
//! runs on an origin of its own, `flux-spotify://localhost` (`http://flux-spotify.localhost` on
//! Windows), in a hidden frame of the window (`src/stores/spotify/frame.ts`): its code can't open
//! the window's storage, where the DM keys are, nor its cookies. The frame's page and script are
//! `src-tauri/spotify/`, served from the binary under a policy of their own.
//!
//! Tauri counts a scheme the app registers as the app's own origin, so an IPC request from the
//! frame would pass for the window's with capabilities/main.json. What keeps the frame from the
//! IPC: on macOS and Linux Tauri gives frames neither its bridge nor the invoke key every request
//! must carry (WebView2 runs both in every frame on Windows), everywhere this policy allows no
//! connections, and every command refuses this origin (ipc_origin.rs; docs/ARCHITECTURE.md, "The
//! Spotify SDK's frame").

use std::borrow::Cow;

use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};

/// The scheme the frame is served on: `FRAME_SCHEME` in src/stores/spotify/frame.ts.
pub const SCHEME: &str = "flux-spotify";

/// The frame's Content Security Policy: its own script, the SDK's script and the SDK's player frame
/// on sdk.scdn.co, and nothing else. No connections of any kind, so neither Tauri's IPC (`ipc:`,
/// `http://ipc.localhost`) nor the Flux server can be reached from it, and no workers.
const POLICY: &str = "default-src 'none'; script-src 'self' https://sdk.scdn.co; \
                      frame-src https://sdk.scdn.co; connect-src 'none'; worker-src 'none'; \
                      base-uri 'none'; form-action 'none'";

const PAGE: &[u8] = include_bytes!("../spotify/index.html");
const SCRIPT: &[u8] = include_bytes!("../spotify/player.js");

/// Answers a request on the scheme: the page and its script; anything else is not found.
pub fn serve(request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let file = match (request.method(), request.uri().path()) {
        (&Method::GET, "/" | "/index.html") => Some((PAGE, "text/html; charset=utf-8")),
        (&Method::GET, "/player.js") => Some((SCRIPT, "text/javascript; charset=utf-8")),
        _ => None,
    };
    let mut response = Response::new(Cow::Borrowed(file.map_or(&[][..], |(body, _)| body)));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(POLICY));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    match file {
        Some((_, content_type)) => {
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        }
        None => *response.status_mut() = StatusCode::NOT_FOUND,
    }
    response
}
