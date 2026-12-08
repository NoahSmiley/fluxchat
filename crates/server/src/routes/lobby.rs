//! The lobby music: the loop the desktop app plays to someone waiting alone in a room
//! (src/stores/voice/lobby.ts). The app doesn't carry its 5.5 MB; it fetches it from here the
//! first time it plays and keeps it.

use axum::{
    http::header,
    response::{IntoResponse, Response},
};

/// The recording. Its address names it: a new one gets a new address, so what the apps keep of it
/// stays right (they cache it for good).
static LOBBY_MUSIC: &[u8] = include_bytes!("../../assets/lobby-music.mp3");

/// GET /api/lobby-music.mp3. Unauthenticated, like the files: there is nothing private in it.
pub async fn lobby_music() -> Response {
    let mut response = (
        [
            (header::CONTENT_TYPE, "audio/mpeg"),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        LOBBY_MUSIC,
    )
        .into_response();
    super::files::harden(response.headers_mut());
    response
}
