//! The lobby music comes from the server (crates/server/src/routes/lobby.rs): the desktop app
//! fetches it the first time it plays and keeps it.

mod common;

#[tokio::test]
async fn the_lobby_music_is_served_to_anyone_and_kept_for_good() {
    let (server, _pool) = common::setup().await;
    let res = server.get("/api/lobby-music.mp3").await;
    res.assert_status_ok();
    assert_eq!(res.header("content-type"), "audio/mpeg");
    assert_eq!(res.header("cache-control"), "public, max-age=31536000, immutable");
    assert_eq!(res.header("x-content-type-options"), "nosniff");
    let body = res.as_bytes();
    assert_eq!(body.len(), 5_583_280);
    // An MP3: an ID3 tag, or a frame's sync bits.
    assert!(body.starts_with(b"ID3") || (body[0] == 0xFF && body[1] & 0xE0 == 0xE0));
}
