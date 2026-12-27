//! Room music over REST: search, the queue and the controls, for the people in the room; their
//! own signed stream URLs; covers. Every change is answered with the room's new state and sent
//! to everyone in the room as `music_state` (crate::music). What a room's music comes from may be
//! another server (crate::music::remote): it is then asked for what this one would do itself, by
//! the same functions (crate::routes::peer_music).

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::music::library::{Quality, Status, Track};
use crate::music::remote::{self, Remote};
use crate::music::requests::Filed;
use crate::music::room::{By, Entry, Readiness, Refusal, RoomState, Source};
use crate::music::stream::{self, Grant, Paced};
use crate::music::youtube::{self, FetchState};
use crate::music::copies::{Kind, OPUS_BITRATE};
use crate::music::{broadcast, matching, now_ms, room_view, Feed, RoomView};
use crate::AppState;

const MAX_QUERY: usize = 200;
const LIBRARY_RESULTS: usize = 20;

/// Music is for the people in the room: its voice participants.
async fn require_listener(state: &AppState, user: &AuthUser, channel_id: &str) -> AppResult<()> {
    match state.gateway.voice_connection(channel_id, &user.id).await {
        Some(_) => Ok(()),
        None => Err(AppError::forbidden("Join the room to play music in it")),
    }
}

/// The other server the room's music is to come from, if admins chose one.
async fn chosen_remote<'a>(state: &'a AppState, channel_id: &str) -> AppResult<Option<&'a Arc<Remote>>> {
    Ok(state.music.remote(&remote::chosen(state, channel_id).await?))
}

fn query_text(q: Option<&str>) -> AppResult<Option<String>> {
    let Some(q) = q.map(str::trim).filter(|q| !q.is_empty()) else {
        return Ok(None);
    };
    if q.chars().count() > MAX_QUERY {
        return Err(AppError::bad_request("Search for at most 200 characters"));
    }
    Ok(Some(q.to_string()))
}

/// A library track as search shows it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackView {
    id: String,
    title: String,
    artist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    art: Option<String>,
    quality: Quality,
}

fn track_view(state: &AppState, track: &Track) -> TrackView {
    TrackView {
        id: track.id.clone(),
        title: track.title.clone(),
        artist: track.artist(),
        album: track.album.clone(),
        duration_ms: track.duration_ms,
        art: track.image.as_deref().map(|image| state.music.art_url(image)),
        quality: track.quality.clone(),
    }
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
}

/// GET /api/music/clock: the server's time, for clients measuring their clock against it.
pub async fn clock(_user: AuthUser) -> Json<Value> {
    Json(json!({ "now": now_ms() }))
}

/// GET /api/music/rooms/{channelId}
pub async fn room(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
) -> AppResult<Json<RoomView>> {
    require_listener(&state, &user, &channel_id).await?;
    let room = state.music.rooms.get(&channel_id).await;
    Ok(Json(room_view(&state, &channel_id, &room).await))
}

/// GET /api/music/rooms/{channelId}/search?q=: the library's tracks for a search. `status` is
/// `off` without a library, `loading` while its index is read for the first time, `unavailable`
/// once a read failed with no index to fall back on.
pub async fn search_library(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Query(query): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    require_listener(&state, &user, &channel_id).await?;
    let Some(q) = query_text(query.q.as_deref())? else {
        return Ok(Json(json!({ "tracks": [], "status": "ok" })));
    };
    if let Some(remote) = chosen_remote(&state, &channel_id).await? {
        let found = remote.ask("search", &json!({ "q": q })).await;
        return Ok(Json(found.unwrap_or_else(|_| json!({ "tracks": [], "status": "unavailable" }))));
    }
    Ok(Json(library_tracks(&state, &q)))
}

/// This server's library's tracks for a search.
pub fn library_tracks(state: &AppState, q: &str) -> Value {
    let Some(library) = &state.music.library else {
        return json!({ "tracks": [], "status": "off" });
    };
    let index = match library.status() {
        Status::Ready(index) => index,
        Status::Loading => return json!({ "tracks": [], "status": "loading" }),
        Status::Unavailable => return json!({ "tracks": [], "status": "unavailable" }),
    };
    let tracks: Vec<TrackView> = index
        .search(q, LIBRARY_RESULTS)
        .into_iter()
        .map(|t| track_view(state, t))
        .collect();
    json!({ "tracks": tracks, "status": "ok" })
}

/// GET /api/music/rooms/{channelId}/youtube?q=: YouTube's videos for a search or a pasted link.
/// A video of a song the library has is answered as that library track instead (`library`), so
/// nothing is listed twice; a pasted link always lists its video.
pub async fn search_youtube(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Query(query): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    require_listener(&state, &user, &channel_id).await?;
    let Some(q) = query_text(query.q.as_deref())? else {
        return Ok(Json(json!({ "videos": [], "library": [], "fromLink": false })));
    };
    if let Some(remote) = chosen_remote(&state, &channel_id).await? {
        return Ok(Json(remote.ask("youtube", &json!({ "q": q })).await?));
    }
    Ok(Json(youtube_videos(&state, &q).await?))
}

/// YouTube's videos for a search as this server finds them, with its library's own copies.
pub async fn youtube_videos(state: &AppState, q: &str) -> AppResult<Value> {
    let from_link = q.contains("youtube.com/") || q.contains("youtu.be/");
    let videos = state.music.youtube.search(q).await.map_err(|e| {
        tracing::warn!("YouTube search for \"{q}\": {e}");
        AppError::new(StatusCode::BAD_GATEWAY, "YouTube isn't answering")
    })?;
    let index = state.music.library.as_ref().and_then(|l| l.index());
    let mut library = Vec::new();
    let mut shown = Vec::new();
    for video in videos {
        if video.live || video.duration_ms.is_none_or(|ms| ms > youtube::MAX_DURATION_MS) {
            continue;
        }
        let in_library = index
            .as_ref()
            .and_then(|i| i.find(&video.artist, &video.song, video.duration_ms));
        if let Some(track) = in_library {
            if !library.iter().any(|t: &TrackView| t.id == track.id) {
                library.push(track_view(state, track));
            }
            if !from_link {
                continue;
            }
        }
        shown.push(video);
    }
    Ok(json!({ "videos": shown, "library": library, "fromLink": from_link }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddRequest {
    source: Source,
    id: String,
    #[serde(default)]
    play_now: bool,
}

/// What an addition was refused for, in the words the client shows.
fn refusal(r: Refusal) -> AppError {
    AppError::new(
        StatusCode::CONFLICT,
        match r {
            Refusal::QueueFull => "The queue is full",
            Refusal::TooManyOfYours => "You have 50 tracks waiting already",
        },
    )
}

/// A track or a video as a new entry this server plays, added by nobody yet; a video's audio
/// begins to be fetched.
pub async fn new_entry(state: &AppState, source: Source, id: &str) -> AppResult<Entry> {
    match source {
        Source::Library => library_entry(state, id).await,
        Source::Youtube => {
            let entry = youtube_entry(state, id).await?;
            drop(state.music.youtube.fetch_again(&entry.source_id));
            Ok(entry)
        }
    }
}

async fn library_entry(state: &AppState, id: &str) -> AppResult<Entry> {
    let library = state
        .music
        .library
        .as_ref()
        .ok_or_else(|| AppError::not_found("There is no library on this server"))?;
    let track = library
        .index()
        .and_then(|index| index.get(id).cloned())
        .ok_or_else(|| AppError::not_found("That track isn't in the library"))?;
    // The file itself says exactly what the stream will be; the index's figures stand in when
    // Jellyfin can't say right now.
    let (quality, size) = match library.detail(id).await {
        Ok(detail) => (detail.quality, detail.size),
        Err(e) => {
            tracing::warn!("Reading library track {id}: {e}");
            (track.quality.clone(), None)
        }
    };
    let duration_ms = track.duration_ms.unwrap_or(0);
    if duration_ms == 0 {
        return Err(AppError::bad_request("The library hasn't finished reading that track"));
    }
    Ok(Entry {
        id: uuid::Uuid::new_v4().to_string(),
        server: state.music.own.clone(),
        source: Source::Library,
        source_id: track.id.clone(),
        artist: track.artist(),
        title: track.title.clone(),
        album: track.album.clone(),
        duration_ms,
        quality: Some(quality),
        image: track.image.clone(),
        size,
        gain: track.gain,
        album_gain: track.album_id.as_deref().and_then(|album| library.index()?.album_gain(album)),
        album_id: track.album_id.clone(),
        added_by: String::new(),
        added_by_name: String::new(),
    })
}

async fn youtube_entry(state: &AppState, id: &str) -> AppResult<Entry> {
    if !youtube::valid_id(id) {
        return Err(AppError::bad_request("That isn't a YouTube video"));
    }
    let video = state.music.youtube.video(id).await.map_err(|e| {
        tracing::warn!("Reading YouTube video {id}: {e}");
        AppError::new(StatusCode::BAD_GATEWAY, "YouTube isn't answering")
    })?;
    if video.live {
        return Err(AppError::bad_request("Live streams can't be played"));
    }
    let duration_ms = video.duration_ms.unwrap_or(0);
    if duration_ms == 0 || duration_ms > youtube::MAX_DURATION_MS {
        return Err(AppError::bad_request("Only videos up to three hours long can be played"));
    }
    Ok(Entry {
        id: uuid::Uuid::new_v4().to_string(),
        server: state.music.own.clone(),
        source: Source::Youtube,
        source_id: video.id.clone(),
        title: matching::clean_title(&video.song),
        artist: video.artist.clone(),
        album: None,
        duration_ms,
        quality: None,
        image: None,
        size: None,
        gain: None,
        album_gain: None,
        album_id: None,
        added_by: String::new(),
        added_by_name: String::new(),
    })
}

/// The person doing something to the music, as the room shows them.
fn by(user: &AuthUser) -> By {
    By { user_id: user.id.clone(), username: user.username.clone() }
}

/// Stores a change to a room's music and tells the room.
async fn changed(state: &AppState, channel_id: &str, room: &RoomState) -> Json<RoomView> {
    broadcast(state, channel_id, room).await;
    Json(room_view(state, channel_id, room).await)
}

/// POST /api/music/rooms/{channelId}/queue: adds a library track or a YouTube video, at the end
/// of the queue or (`playNow`) in place of what plays.
pub async fn add(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Json(body): Json<AddRequest>,
) -> AppResult<Json<RoomView>> {
    require_listener(&state, &user, &channel_id).await?;
    let mut entry = match chosen_remote(&state, &channel_id).await? {
        Some(remote) => {
            let entry: Entry = remote.ask("entry", &json!({ "source": body.source, "id": body.id })).await?;
            Entry { id: uuid::Uuid::new_v4().to_string(), server: remote.peer.id.clone(), ..entry }
        }
        None => new_entry(&state, body.source, &body.id).await?,
    };
    (entry.added_by, entry.added_by_name) = (user.id.clone(), user.username.clone());
    let readiness = state.music.readiness(&entry);
    let now = now_ms();
    let (added, room) = state
        .music
        .rooms
        .update(&channel_id, |room| room.add(entry, body.play_now, now, &readiness))
        .await?;
    added.map_err(refusal)?;
    Ok(changed(&state, &channel_id, &room).await)
}

/// DELETE /api/music/rooms/{channelId}/queue/{entryId}: takes an entry out (the current one is
/// skipped). Anyone in the room may.
pub async fn remove(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path((channel_id, entry_id)): Path<(String, String)>,
) -> AppResult<Json<RoomView>> {
    require_listener(&state, &user, &channel_id).await?;
    let now = now_ms();
    let music = &state.music;
    let (removed, room) = music
        .rooms
        .update(&channel_id, |room| {
            let next = room.next().map(|e| music.readiness(e)).unwrap_or(Readiness::Waiting);
            room.remove(&entry_id, now, &next, Some(by(&user)))
        })
        .await?;
    if !removed {
        return Err(AppError::not_found("That track isn't in the queue"));
    }
    Ok(changed(&state, &channel_id, &room).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    /// `play`, `pause`, `seek` or `skip`.
    action: String,
    position_ms: Option<i64>,
    /// The entry the client means: a control meant for a track that has changed meanwhile
    /// (two people pressing Skip at once) is refused rather than applied to the next one.
    entry_id: Option<String>,
}

/// POST /api/music/rooms/{channelId}/control: play, pause, seek or skip, for the whole room.
pub async fn control(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Json(body): Json<ControlRequest>,
) -> AppResult<Json<RoomView>> {
    require_listener(&state, &user, &channel_id).await?;
    if !matches!(body.action.as_str(), "play" | "pause" | "seek" | "skip") {
        return Err(AppError::bad_request("Unknown action"));
    }
    if body.action == "seek" && body.position_ms.is_none() {
        return Err(AppError::bad_request("A seek needs a position"));
    }
    let now = now_ms();
    let music = &state.music;
    let (applied, room) = music
        .rooms
        .update(&channel_id, |room| {
            let current = room.current.as_ref().map(|c| c.entry.id.as_str());
            if body.entry_id.is_some() && body.entry_id.as_deref() != current {
                return false;
            }
            match body.action.as_str() {
                "play" => room.resume(now, Some(by(&user))),
                "pause" => room.pause(now, Some(by(&user))),
                "seek" => room.seek(body.position_ms.unwrap_or(0), now),
                _ => {
                    let next = room.next().map(|e| music.readiness(e)).unwrap_or(Readiness::Waiting);
                    room.skip(now, &next, Some(by(&user)));
                }
            }
            true
        })
        .await?;
    if !applied {
        return Err(AppError::new(StatusCode::CONFLICT, "The track changed meanwhile"));
    }
    Ok(changed(&state, &channel_id, &room).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRequest {
    entry_id: String,
    /// What the listener chose: Opus (everyone's) or lossless.
    quality: stream::Quality,
    /// False from a player that can't play Ogg Opus (WebKit before Safari 18.4): it gets the
    /// lossless feed whatever the budget.
    #[serde(default = "yes")]
    can_opus: bool,
}

/// A listener's request as main passes it on to the server that plays the entry, with the room as
/// it is now.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestStreamRequest {
    pub room: crate::music::guests::GuestRoom,
    pub entry_id: String,
    pub user_id: String,
    pub quality: stream::Quality,
    pub can_opus: bool,
}

fn yes() -> bool {
    true
}

/// What a listener will hear.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivered {
    url: String,
    quality: stream::Quality,
    /// What the stream is: `opus`, `flac`, or a lossy original's codec (`mp3`, `aac`).
    codec: String,
    /// Whether it is lossless.
    lossless: bool,
    /// Bits per second the stream carries.
    bitrate: u32,
    /// Why it is Opus when lossless was asked for: `budget` (the room's upload is full) or
    /// `share` (a screen share is live).
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

/// POST /api/music/rooms/{channelId}/stream: a URL for the caller to stream the current or next
/// entry. Opus unless they chose lossless; lossless while the room's upload budget allows it and
/// no screen share is live, Opus otherwise.
pub async fn stream_url(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Json(body): Json<StreamRequest>,
) -> AppResult<Json<Value>> {
    require_listener(&state, &user, &channel_id).await?;
    let room = state.music.rooms.get(&channel_id).await;
    let entry = up_now_or_next(&room, &body.entry_id)
        .ok_or_else(|| AppError::new(StatusCode::CONFLICT, "That track isn't up"))?
        .0
        .clone();
    if state.music.is_ours(&entry) {
        let delivered = deliver(&state, channel_id, &entry, user.id, body.quality, body.can_opus);
        return Ok(Json(json!(delivered)));
    }
    let Some(remote) = state.music.remote(&entry.server) else {
        return Err(AppError::new(StatusCode::BAD_GATEWAY, "The music server that track is from is gone"));
    };
    let current = room.current.as_ref().map(|c| c.entry.clone());
    let next = room.queue.iter().take(2).cloned().collect();
    let request = GuestStreamRequest {
        room: remote::guest_room(&state, &channel_id, current, next).await,
        entry_id: entry.id,
        user_id: user.id,
        quality: body.quality,
        can_opus: body.can_opus,
    };
    Ok(Json(remote.ask("stream", &request).await?))
}

/// What `user_id` gets of one of this server's entries, current or next in `channel_id`, and the
/// URL for it.
pub fn deliver(state: &AppState, channel_id: String, entry: &Entry, user_id: String, asked: stream::Quality, can_opus: bool) -> Delivered {
    let plan = state.music.plan(entry);
    let wants_lossless = asked == stream::Quality::Lossless || !can_opus;
    let mut quality = if wants_lossless { stream::Quality::Lossless } else { stream::Quality::Opus };
    let mut reason = None;
    if wants_lossless && plan.opus != plan.lossless {
        state.music.on_lossless(&channel_id);
        if can_opus && state.music.share.live() {
            (quality, reason) = (stream::Quality::Opus, Some("share"));
        } else if !state.music.budget.lossless(&entry.id, &user_id, feed_bitrate(entry, plan.lossless), !can_opus) {
            (quality, reason) = (stream::Quality::Opus, Some("budget"));
        }
    }
    // A copy that couldn't be made: the original file through Jellyfin instead.
    let mut feed = plan.feed(quality);
    if let Feed::Copy(kind) = feed {
        if matches!(state.music.copy(entry, kind).map(|rx| rx.borrow().clone()), Some(FetchState::Failed(_))) {
            feed = Feed::Original;
            reason = None;
        }
    }
    let (codec, lossless) = match feed {
        Feed::Copy(Kind::Opus) => ("opus".to_string(), false),
        Feed::Copy(Kind::Flac | Kind::Cd { .. }) => ("flac".to_string(), true),
        Feed::Original => {
            let original = entry.quality.clone().unwrap_or_default();
            (original.codec.unwrap_or_else(|| "opus".into()), original.lossless)
        }
    };
    let grant = Grant {
        channel_id,
        entry_id: entry.id.clone(),
        user_id,
        quality,
        expires: now_ms() + stream::URL_LIFETIME_MS,
    };
    Delivered {
        url: state.music.stream_url(&state.music.signer.sign(&grant)),
        bitrate: feed_bitrate(entry, feed),
        codec,
        lossless,
        // What the listener gets: a lossless original in place of a copy that failed is lossless.
        quality: if feed == Feed::Original && lossless { stream::Quality::Lossless } else { quality },
        reason,
    }
}

/// What a feed of an entry carries, in bits per second: an Opus copy's 256 kbps; a FLAC copy's,
/// the original's frames, as much as the original; a CD-quality copy's, the original's brought
/// down to 16 bits, its rate and two channels (FLAC packs either about as well).
fn feed_bitrate(entry: &Entry, feed: Feed) -> u32 {
    match feed {
        Feed::Original | Feed::Copy(Kind::Flac) => entry.bitrate(),
        Feed::Copy(Kind::Opus) => OPUS_BITRATE,
        Feed::Copy(Kind::Cd { rate }) => {
            let q = entry.quality.clone().unwrap_or_default();
            let depth = 16.0 / f64::from(q.bit_depth.unwrap_or(16).max(16));
            let rates = f64::from(rate) / f64::from(q.sample_rate.unwrap_or(rate).max(rate));
            let channels = 2.0 / f64::from(q.channels.unwrap_or(2).max(2));
            (f64::from(entry.bitrate()) * depth * rates * channels) as u32
        }
    }
}

/// The entry if it is the room's current one (`.1` false) or the next (`.1` true).
fn up_now_or_next<'a>(room: &'a RoomState, entry_id: &str) -> Option<(&'a Entry, bool)> {
    if let Some(current) = room.current.as_ref().filter(|c| c.entry.id == entry_id) {
        return Some((&current.entry, false));
    }
    room.next().filter(|e| e.id == entry_id).map(|e| (e, true))
}

/// What a stream URL is for now, and whether that is only next: refused once its listener left the
/// room or the entry is no longer up. Of a room of main's, as main last told (crate::music::guests).
async fn granted(state: &AppState, grant: &Grant) -> Result<(Entry, bool), StatusCode> {
    let up = if let Some(room) = state.music.guests.get(&grant.channel_id) {
        if !room.listeners.contains(&grant.user_id) {
            return Err(StatusCode::FORBIDDEN);
        }
        room.up(&grant.entry_id).map(|(e, is_next)| (e.clone(), is_next))
    } else {
        if state.gateway.voice_connection(&grant.channel_id, &grant.user_id).await.is_none() {
            return Err(StatusCode::FORBIDDEN);
        }
        let room = state.music.rooms.get(&grant.channel_id).await;
        up_now_or_next(&room, &grant.entry_id).map(|(e, is_next)| (e.clone(), is_next))
    };
    up.filter(|(entry, _)| state.music.is_ours(entry)).ok_or(StatusCode::GONE)
}

fn audio_headers(response: &mut Response) {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

/// GET /api/music/stream/{token}: the audio itself. The token is checked, and so is the room:
/// the caller must still be in it, and the entry still current or next (next: its start only).
pub async fn stream_audio(
    State(state): State<Arc<AppState>>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let grant = state
        .music
        .signer
        .verify(&token, now_ms())
        .ok_or(AppError::Status(StatusCode::UNAUTHORIZED))?;
    let (entry, mut is_next) = granted(&state, &grant).await.map_err(AppError::Status)?;
    let range = headers.get(header::RANGE).and_then(|r| r.to_str().ok());

    // A preload asking past its first seconds waits until its track is up, rather than failing:
    // a player that buffers ahead then simply has more to play from.
    if is_next && starts_past_head(&state, &entry, grant.quality, range) {
        if !until_current(&state, &grant).await {
            return Err(AppError::Status(StatusCode::GONE));
        }
        is_next = false;
    }

    let mut response = match (entry.source, state.music.plan(&entry).feed(grant.quality)) {
        (Source::Youtube, _) => youtube_audio(&state, &entry, range, is_next).await?,
        (Source::Library, Feed::Original) => library_audio(&state, &grant, &entry, range, is_next).await?,
        (Source::Library, Feed::Copy(kind)) => library_copy(&state, &grant, &entry, kind, range, is_next).await?,
    };
    audio_headers(&mut response);
    Ok(response)
}

/// How long a preload's request past its head may wait for its track to come up.
const PRELOAD_WAIT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// The byte size of an entry's stream in `quality`, when the server knows it.
fn stream_size(state: &AppState, entry: &Entry, quality: stream::Quality) -> Option<u64> {
    match entry.source {
        Source::Library => match state.music.plan(entry).feed(quality) {
            Feed::Original => entry.size,
            Feed::Copy(kind) => match &*state.music.copy(entry, kind)?.borrow() {
                FetchState::Ready { size, .. } => Some(*size),
                _ => None,
            },
        },
        Source::Youtube => match &*state.music.youtube.fetch(&entry.source_id).borrow() {
            FetchState::Ready { size, .. } => Some(*size),
            _ => None,
        },
    }
}

/// Whether a request for a preload starts beyond the first seconds it is given.
fn starts_past_head(state: &AppState, entry: &Entry, quality: stream::Quality, range: Option<&str>) -> bool {
    let Some(size) = stream_size(state, entry, quality) else {
        return false;
    };
    let head = stream::head_bytes(size, entry.duration_ms);
    stream::parse_range(range, size).is_some_and(|(start, _)| start >= head)
}

/// Waits until the grant's entry is the room's current track: true then, false once it is neither
/// current nor next any more, its listener is gone, or after [`PRELOAD_WAIT`].
async fn until_current(state: &AppState, grant: &Grant) -> bool {
    let deadline = tokio::time::Instant::now() + PRELOAD_WAIT;
    while tokio::time::Instant::now() < deadline {
        match granted(state, grant).await {
            Ok((_, false)) => return true,
            Ok((_, true)) => tokio::time::sleep(std::time::Duration::from_millis(250)).await,
            Err(_) => return false,
        }
    }
    false
}

/// A library track's original file through Jellyfin, the listener's range passed on (narrowed to
/// the first seconds for a preload).
async fn library_audio(
    state: &AppState,
    grant: &Grant,
    entry: &Entry,
    range: Option<&str>,
    is_next: bool,
) -> AppResult<Response> {
    let library = state.music.library.as_ref().ok_or(AppError::Status(StatusCode::NOT_FOUND))?;
    let mut asked = range.map(str::to_string);
    if is_next {
        if let Some(size) = entry.size {
            let head = stream::head_bytes(size, entry.duration_ms);
            let (start, end) = stream::parse_range(range, size).unwrap_or((0, size - 1));
            if start >= head {
                return Err(AppError::Status(StatusCode::RANGE_NOT_SATISFIABLE));
            }
            asked = Some(format!("bytes={start}-{}", end.min(head - 1)));
        }
    }
    let asked = asked.and_then(|r| HeaderValue::from_str(&r).ok());
    let upstream = match library.original(&entry.source_id, asked.as_ref()).await {
        Ok(upstream) => upstream,
        Err(e) => return Err(library_down(state, grant, entry, e).await),
    };
    let mut response = Response::builder().status(upstream.status().as_u16());
    for name in [header::CONTENT_TYPE, header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES] {
        if let Some(value) = upstream.headers().get(&name) {
            response = response.header(name, value.clone());
        }
    }
    let body = Paced::new(Box::pin(upstream.bytes_stream().map_err(std::io::Error::other)), entry.bitrate());
    response
        .body(Body::from_stream(body))
        .map_err(|e| AppError::Internal(Box::new(e)))
}

/// A copy the server made of a library track (crate::music::copies), by range, once it is there.
async fn library_copy(state: &AppState, grant: &Grant, entry: &Entry, kind: Kind, range: Option<&str>, is_next: bool) -> AppResult<Response> {
    let library = state.music.library.as_ref().ok_or(AppError::Status(StatusCode::NOT_FOUND))?;
    match ready(state.music.copies.get_again(library, &entry.source_id, kind)).await {
        FetchState::Ready { path, size, mime } => {
            let bitrate = u32::try_from(size * 8 * 1000 / entry.duration_ms.max(1)).unwrap_or(OPUS_BITRATE);
            serve_file(&path, size, mime, range, entry, is_next, bitrate).await
        }
        // A copy that couldn't be made: the original, through Jellyfin.
        FetchState::Failed(_) => library_audio(state, grant, entry, range, is_next).await,
        FetchState::Fetching => Err(AppError::Status(StatusCode::SERVICE_UNAVAILABLE)),
    }
}

/// How long a stream request waits for a file being fetched or transcoded.
const FILE_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

/// A fetch's outcome, waiting up to [`FILE_WAIT`] for one still under way.
async fn ready(mut rx: tokio::sync::watch::Receiver<FetchState>) -> FetchState {
    let waited = tokio::time::timeout(FILE_WAIT, rx.wait_for(|s| *s != FetchState::Fetching)).await;
    match waited {
        Ok(Ok(state)) => state.clone(),
        _ => FetchState::Fetching,
    }
}

/// Jellyfin failed a stream of the current track: everyone would hit the same wall, so the room
/// pauses and says why, rather than skipping through a queue the library can't play. A room of
/// main's is main's to pause: it is told.
async fn library_down(state: &AppState, grant: &Grant, entry: &Entry, e: reqwest::Error) -> AppError {
    tracing::warn!("Streaming library track {} from Jellyfin: {e}", entry.source_id);
    if e.status().is_some_and(|s| s == reqwest::StatusCode::RANGE_NOT_SATISFIABLE) {
        return AppError::Status(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    if state.music.guests.get(&grant.channel_id).is_some() {
        state.music.guests.note_down(&entry.id);
        return AppError::Status(StatusCode::BAD_GATEWAY);
    }
    let now = now_ms();
    let paused = state
        .music
        .rooms
        .update(&grant.channel_id, |room| {
            let current = room.current.as_ref().is_some_and(|c| c.entry.id == entry.id);
            if current && room.is_playing() {
                room.pause(now, None);
                room.say("Paused: the library isn't answering", now);
            }
        })
        .await;
    if let Ok(((), room)) = paused {
        broadcast(state, &grant.channel_id, &room).await;
    }
    AppError::Status(StatusCode::BAD_GATEWAY)
}

/// A YouTube video's audio from the server's copy, by range, once it is there.
async fn youtube_audio(state: &AppState, entry: &Entry, range: Option<&str>, is_next: bool) -> AppResult<Response> {
    match ready(state.music.youtube.fetch(&entry.source_id)).await {
        FetchState::Ready { path, size, mime } => serve_file(&path, size, mime, range, entry, is_next, entry.bitrate()).await,
        _ => Err(AppError::Status(StatusCode::SERVICE_UNAVAILABLE)),
    }
}

/// A cached file by range, paced at `bitrate`: a preload's first seconds only.
async fn serve_file(
    path: &std::path::Path,
    size: u64,
    mime: &'static str,
    range: Option<&str>,
    entry: &Entry,
    is_next: bool,
    bitrate: u32,
) -> AppResult<Response> {
    youtube::touch(path);
    let limit = if is_next { stream::head_bytes(size, entry.duration_ms) } else { size };
    let (start, end, partial) = match stream::parse_range(range, size) {
        Some((start, _)) if start >= limit => return Err(AppError::Status(StatusCode::RANGE_NOT_SATISFIABLE)),
        Some((start, end)) => (start, end.min(limit - 1), true),
        None if limit < size => (0, limit - 1, true),
        None => (0, size - 1, false),
    };
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let length = end - start + 1;
    let reader = tokio_util::io::ReaderStream::with_capacity(file.take(length), 64 * 1024);
    let body = Paced::new(Box::pin(reader), bitrate);
    let mut response = Response::builder()
        .status(if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK })
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, length)
        .header(header::ACCEPT_RANGES, "bytes");
    if partial {
        response = response.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    response
        .body(Body::from_stream(body))
        .map_err(|e| AppError::Internal(Box::new(e)))
}

#[derive(Deserialize)]
pub struct ArtQuery {
    w: Option<u32>,
}

/// GET /api/music/art/{imageId}?w=: a library cover, for `<img>` (no session): only the images
/// of tracks in the library's index, at 96, 320 or 640 pixels.
pub async fn art(
    State(state): State<Arc<AppState>>,
    Path(image_id): Path<String>,
    Query(query): Query<ArtQuery>,
) -> AppResult<Response> {
    let library = state.music.library.as_ref().ok_or(AppError::Status(StatusCode::NOT_FOUND))?;
    let known = library
        .index()
        .is_some_and(|index| index.tracks.iter().any(|t| t.image.as_deref() == Some(image_id.as_str())));
    if !known {
        return Err(AppError::Status(StatusCode::NOT_FOUND));
    }
    let width = match query.w.unwrap_or(320) {
        0..=96 => 96,
        97..=320 => 320,
        _ => 640,
    };
    let upstream = library.image(&image_id, width).await.map_err(|e| {
        tracing::warn!("Cover {image_id} from Jellyfin: {e}");
        AppError::Status(StatusCode::BAD_GATEWAY)
    })?;
    let mime = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|t| t.starts_with("image/"))
        .unwrap_or("image/jpeg")
        .to_string();
    let bytes = upstream.bytes().await.map_err(|e| AppError::Internal(Box::new(e)))?;
    Ok((
        [(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "public, max-age=86400".to_string())],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestBody {
    entry_id: String,
}

/// POST /api/music/rooms/{channelId}/request: an admin asks for a YouTube entry's album in the
/// library (crate::music::requests).
pub async fn request_album(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
    Json(body): Json<RequestBody>,
) -> AppResult<Json<Value>> {
    require_listener(&state, &user, &channel_id).await?;
    let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
        .bind(&channel_id)
        .fetch_one(&state.db)
        .await?;
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let room = state.music.rooms.get(&channel_id).await;
    let entry = room
        .current
        .iter()
        .map(|c| &c.entry)
        .chain(room.queue.iter())
        .find(|e| e.id == body.entry_id && e.source == Source::Youtube)
        .ok_or_else(|| AppError::not_found("That YouTube track isn't in this room"))?;
    let filed: Filed = match chosen_remote(&state, &channel_id).await? {
        Some(remote) => remote.ask("request", &json!({ "artist": entry.artist, "title": entry.title })).await?,
        None => file_request(&state, &entry.artist, &entry.title).await?,
    };
    tracing::info!("{} asked for {} by {} ({})", user.username, filed.album, filed.artist, filed.state);
    Ok(Json(json!(filed)))
}

/// Asks for a song's album in this server's library.
pub async fn file_request(state: &AppState, artist: &str, title: &str) -> AppResult<Filed> {
    use crate::music::requests::RequestError;
    let requests = state
        .music
        .requests
        .as_ref()
        .ok_or_else(|| AppError::not_found("Requests aren't set up on this server"))?;
    let album = requests.find_album(artist, title).await.map_err(|e| match e {
        RequestError::NotFound => AppError::not_found("MusicBrainz doesn't know this song"),
        RequestError::Refused(why) | RequestError::Unreachable(why) => {
            tracing::warn!("Finding the album of {title}: {why}");
            AppError::new(StatusCode::BAD_GATEWAY, "MusicBrainz isn't answering")
        }
    })?;
    requests.file(&album).await.map_err(|e| match e {
        RequestError::Refused(why) => AppError::new(StatusCode::BAD_GATEWAY, format!("The library said no: {why}")),
        RequestError::NotFound | RequestError::Unreachable(_) => {
            AppError::new(StatusCode::BAD_GATEWAY, "The library isn't answering")
        }
    })
}

/// A server rooms can have their music from, as the apps list it for admins to choose.
#[derive(Serialize)]
pub struct MusicServerView {
    id: String,
    name: String,
    /// It answered this server when last asked.
    up: bool,
}

/// GET /api/music/servers: those servers, this one first (used when nobody chose).
pub async fn list_music_servers(State(state): State<Arc<AppState>>, _user: AuthUser) -> Json<Vec<MusicServerView>> {
    let music = &state.music;
    let own = MusicServerView { id: music.own.clone(), name: music.own_name.clone(), up: true };
    let others = music.remotes.iter().map(|r| MusicServerView { id: r.peer.id.clone(), name: r.peer.name.clone(), up: r.up() });
    Json(std::iter::once(own).chain(others).collect())
}

/// A choice of a server, for music or files, from a request: `null` clears it, an id must be one there is.
pub fn chosen_server(state: &AppState, id: Option<&str>) -> AppResult<Option<String>> {
    match id {
        Some(id) if id != state.music.own && state.music.remote(id).is_none() => Err(AppError::bad_request("No such server")),
        id => Ok(id.map(String::from)),
    }
}

/// A choice by its name, for the audit log.
pub fn server_name(state: &AppState, id: Option<&str>) -> Option<String> {
    let id = id?;
    let name = if id == state.music.own { Some(&state.music.own_name) } else { state.music.remote(id).map(|r| &r.peer.name) };
    Some(name.map_or(id, |name| name.as_str()).to_string())
}
