//! Room music against stand-ins that answer like the real services: a Jellyfin (the routes and
//! fields Flux reads, as Jellyfin's AudioController and items API give them and Volumes reads
//! them on the owner's server), MusicBrainz, athion-books (`POST /v1/music/requests`), LiveKit's
//! room list, a yt-dlp script with canned searches and downloads, and an ffmpeg script that
//! "makes" copies by writing out what it is fed (and says what it was asked) and measures tracks
//! as ebur128 would.

// Its yt-dlp and ffmpeg are shell scripts.
#![cfg(unix)]

mod common;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use common::ws_helpers::{drain_messages, recv_json, send_json, ws_connect, WsStream};
use serde_json::{json, Value};

const TOKEN: &str = "jellyfin-flux-token";

/// What the stand-ins were asked.
#[derive(Default)]
struct Seen {
    /// Paths with their query, in order.
    requests: Vec<String>,
    /// Bodies athion-books was sent, with their bearer.
    filed: Vec<(String, Value)>,
    /// Audio answers with 500 while set.
    audio_down: bool,
    /// LiveKit has a screen room with someone publishing while set.
    sharing: bool,
    /// The track list: each page takes this long, fails while `items_down`, and carries this many
    /// more made-up tracks. How many track pages were being answered at once, at most.
    items_delay_ms: u64,
    items_down: bool,
    extra_tracks: usize,
    pages_in_flight: usize,
    most_pages_at_once: usize,
}

type Shared = Arc<Mutex<Seen>>;

fn tracks() -> Value {
    json!([
        { "Id": "t1", "Name": "Harder, Better, Faster, Stronger", "Artists": ["Daft Punk"], "AlbumArtist": "Daft Punk",
          "Album": "Discovery", "AlbumId": "al1", "AlbumPrimaryImageTag": "tag", "RunTimeTicks": 2_240_000_000u64,
          "NormalizationGain": -9.5, "Container": "flac",
          "MediaStreams": [{ "Type": "Audio", "Codec": "flac", "BitDepth": 16, "SampleRate": 44100, "Channels": 2 }] },
        { "Id": "t2", "Name": "One More Time", "Artists": ["Daft Punk"], "AlbumArtist": "Daft Punk",
          "Album": "Discovery", "AlbumId": "al1", "AlbumPrimaryImageTag": "tag", "RunTimeTicks": 3_200_000_000u64,
          "NormalizationGain": -6.0, "Container": "flac",
          "MediaStreams": [{ "Type": "Audio", "Codec": "flac", "BitDepth": 16, "SampleRate": 44100, "Channels": 2 }] },
        { "Id": "t3", "Name": "Everlong", "Artists": ["Foo Fighters"], "AlbumArtist": "Foo Fighters",
          "Album": "The Colour and the Shape", "AlbumId": "al2", "RunTimeTicks": 2_500_000_000u64,
          "NormalizationGain": -11.0, "Container": "flac",
          "MediaStreams": [{ "Type": "Audio", "Codec": "flac", "BitDepth": 24, "SampleRate": 96000, "Channels": 2 }] },
        { "Id": "t4", "Name": "Midnight City", "Artists": ["M83"], "AlbumArtist": "M83",
          "Album": "Hurry Up, We're Dreaming", "AlbumId": "al3", "RunTimeTicks": 2_440_000_000u64,
          "Container": "mp3", "MediaStreams": [{ "Type": "Audio", "Codec": "mp3", "BitRate": 320000, "SampleRate": 44100, "Channels": 2 }] },
    ])
}

fn albums() -> Value {
    json!([
        { "Id": "al1", "Name": "Discovery", "NormalizationGain": -7.0 },
        { "Id": "al2", "Name": "The Colour and the Shape" },
    ])
}

/// The bytes of a track's file: 2 MB, each byte its offset mod 251.
const FILE_SIZE: usize = 2_000_000;
fn file_bytes() -> Vec<u8> {
    (0..FILE_SIZE).map(|i| (i % 251) as u8).collect()
}

fn authorized(headers: &HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok()) == Some(format!("MediaBrowser Token=\"{TOKEN}\"").as_str())
}

fn note(seen: &Shared, path: &str, query: &HashMap<String, String>) {
    let mut keys: Vec<_> = query.iter().map(|(k, v)| format!("{k}={v}")).collect();
    keys.sort();
    seen.lock().unwrap().requests.push(format!("{path}?{}", keys.join("&")));
}

async fn me(headers: HeaderMap) -> Response {
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(json!({ "Id": "flux-user", "Name": "flux", "Policy": { "IsAdministrator": false } })).into_response()
}

async fn items(
    State(seen): State<Shared>,
    Path(user): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    note(&seen, &format!("/Users/{user}/Items"), &query);
    if !authorized(&headers) || user != "flux-user" {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let albums_asked = query.get("IncludeItemTypes").map(String::as_str) == Some("MusicAlbum");
    let (delay, down, extra) = {
        let mut seen = seen.lock().unwrap();
        if !albums_asked {
            seen.pages_in_flight += 1;
            seen.most_pages_at_once = seen.most_pages_at_once.max(seen.pages_in_flight);
        }
        (seen.items_delay_ms, seen.items_down, seen.extra_tracks)
    };
    tokio::time::sleep(Duration::from_millis(delay)).await;
    if !albums_asked {
        seen.lock().unwrap().pages_in_flight -= 1;
    }
    if down {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let mut all = if albums_asked { albums() } else { tracks() }.as_array().unwrap().clone();
    if !albums_asked {
        all.extend((0..extra).map(|i| json!({
            "Id": format!("x{i}"), "Name": format!("Song {i}"), "Artists": ["Many"], "AlbumArtist": "Many",
            "Album": "Lots", "AlbumId": "alx", "RunTimeTicks": 1_800_000_000u64, "Container": "flac",
            "MediaStreams": [{ "Type": "Audio", "Codec": "flac", "BitDepth": 16, "SampleRate": 44100, "Channels": 2 }],
        })));
    }
    let start: usize = query.get("StartIndex").and_then(|s| s.parse().ok()).unwrap_or(0);
    let limit: usize = query.get("Limit").and_then(|s| s.parse().ok()).unwrap_or(100);
    let page: Vec<Value> = all.iter().skip(start).take(limit).cloned().collect();
    Json(json!({ "Items": page, "TotalRecordCount": all.len(), "StartIndex": start })).into_response()
}

async fn item(State(seen): State<Shared>, Path((user, id)): Path<(String, String)>, headers: HeaderMap) -> Response {
    note(&seen, &format!("/Users/{user}/Items/{id}"), &HashMap::new());
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(mut track) = tracks().as_array().unwrap().iter().find(|t| t["Id"] == id).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let streams = track["MediaStreams"].clone();
    let container = track["Container"].clone();
    let bitrate = if container == "mp3" { 320_000 } else { 1_000_000 };
    track["MediaSources"] = json!([{ "Id": id, "Container": container, "Size": FILE_SIZE, "Bitrate": bitrate, "MediaStreams": streams }]);
    Json(track).into_response()
}

/// `/Audio/{id}/stream?static=true`: the file, by range, as Jellyfin's AudioController answers it.
async fn audio(
    State(seen): State<Shared>,
    Path(file): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    note(&seen, &format!("/Audio/{file}"), &query);
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if seen.lock().unwrap().audio_down {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let bytes = file_bytes();
    let range = headers.get("range").and_then(|r| r.to_str().ok()).and_then(|r| r.strip_prefix("bytes="));
    let Some(range) = range else {
        return ([("content-type", "audio/flac"), ("accept-ranges", "bytes")], bytes).into_response();
    };
    let (start, end) = range.split_once('-').unwrap();
    let start: usize = start.parse().unwrap();
    let end: usize = if end.is_empty() { FILE_SIZE - 1 } else { end.parse::<usize>().unwrap().min(FILE_SIZE - 1) };
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header("content-type", "audio/flac")
        .header("accept-ranges", "bytes")
        .header("content-range", format!("bytes {start}-{end}/{FILE_SIZE}"))
        .body(Body::from(bytes[start..=end].to_vec()))
        .unwrap()
}

async fn image(Path(id): Path<String>, headers: HeaderMap) -> Response {
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ([("content-type", "image/jpeg")], format!("cover of {id}")).into_response()
}

/// MusicBrainz's recording search, for the Daft Punk song only.
async fn musicbrainz(Query(query): Query<HashMap<String, String>>) -> Json<Value> {
    let q = query.get("query").cloned().unwrap_or_default();
    if !q.contains("Daft Punk") {
        return Json(json!({ "recordings": [] }));
    }
    Json(json!({ "recordings": [{
        "title": "Harder, Better, Faster, Stronger", "score": 100, "artist-credit": [{ "name": "Daft Punk" }],
        "releases": [{ "status": "Official", "date": "2001-03-12",
            "release-group": { "id": "rg-discovery", "title": "Discovery", "primary-type": "Album", "secondary-types": [] } }],
    }]}))
}

/// athion-books' `POST /v1/music/requests`: a request of a non-admin member waits ("pending"),
/// answered in its member-facing shape.
async fn books_request(State(seen): State<Shared>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let bearer = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    seen.lock().unwrap().filed.push((bearer, body.clone()));
    Json(json!({ "id": "r1", "title": "Discovery", "artist": "Daft Punk", "state": "pending", "progress": 0.0 })).into_response()
}

async fn fake_services() -> (String, Shared) {
    let seen = Shared::default();
    let app = Router::new()
        .route("/Users/Me", get(me))
        .route("/Users/{user}/Items", get(items))
        .route("/Users/{user}/Items/{id}", get(item))
        .route("/Audio/{*file}", get(audio))
        .route("/Items/{id}/Images/Primary", get(image))
        .route("/ws/2/recording", get(musicbrainz))
        .route("/v1/music/requests", post(books_request))
        .route("/twirp/livekit.RoomService/ListRooms", post(livekit_rooms))
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, seen)
}

/// LiveKit's room list: the voice room's screen room with someone sharing, while `sharing`.
async fn livekit_rooms(State(seen): State<Shared>, headers: HeaderMap) -> Response {
    if !headers.get("authorization").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("Bearer ")) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let sharing = seen.lock().unwrap().sharing;
    let rooms = if sharing { json!([{ "name": "voice:screen", "num_publishers": 1 }]) } else { json!([{ "name": "voice" }]) };
    Json(json!({ "rooms": rooms })).into_response()
}

/// ffmpeg's stand-in: `-version` answers; a loudness pass ("-" as output) reports a library
/// original (fed on its input) at -10 LUFS peaking at +0.5 dBTP and a YouTube video (a file) at
/// -20 LUFS peaking at -5, in ebur128's words, its arguments to measured.log (it takes a second
/// while `measure-slow` exists); a copy is what it is fed, written to its output (the last
/// argument). Each copy's arguments go to ffmpeg.log; while `ffmpeg-fails` exists, copies fail.
const FAKE_FFMPEG: &str = r#"#!/bin/sh
here=$(dirname "$0")
last=""
for arg in "$@"; do
  case "$arg" in -version) echo "ffmpeg version 7.1-fake Copyright"; exit 0 ;; esac
  last="$arg"
done
if [ "$last" = "-" ]; then
  case "$*" in
    *pipe:0*) cat > /dev/null; i="-10.0"; peak="0.5" ;;
    *) i="-20.0"; peak="-5.0" ;;
  esac
  if [ -e "$here/measure-slow" ]; then sleep 1; fi
  echo "$@" >> "$here/measured.log"
  printf '[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         %s LUFS
    Threshold: -20.0 LUFS

  True peak:
    Peak:       %s dBFS
' "$i" "$peak" >&2
  exit 0
fi
echo "$@" >> "$here/ffmpeg.log"
if [ -e "$here/ffmpeg-fails" ]; then cat > /dev/null; echo "Invalid data found when processing input" >&2; exit 1; fi
cat > "$last"
"#;

/// An ffmpeg that isn't there: the library's tracks go out as their original files.
const NO_FFMPEG: &str = "#!/bin/sh
exit 127
";

/// yt-dlp's stand-in: canned search lines, a video's own line, and downloads that write the info
/// file and then the audio (`failfailfai` fails).
const FAKE_YT_DLP: &str = r#"#!/bin/sh
here=$(dirname "$0")
mode=""; info=""; out=""; target=""; prev=""; rest=""
for arg in "$@"; do
  if [ -n "$rest" ]; then target="$arg"; continue; fi
  case "$arg" in
    --) rest=1 ;;
    --version) echo "2026.12.06"; exit 0 ;;
    -U) echo "Latest version: 2026.12.06"; exit 0 ;;
    --flat-playlist) mode=search ;;
    --skip-download) mode=video ;;
    --write-info-json) mode=download ;;
  esac
  if [ "$prev" = "-o" ]; then
    case "$arg" in infojson:*) info="${arg#infojson:}" ;; *) out="$arg" ;; esac
  fi
  prev="$arg"
done
id="${target##*v=}"
case "$mode" in
  search) if [ "${target#*youtube.com}" != "$target" ]; then grep "\"$id\"" "$here/search.jsonl"; else cat "$here/search.jsonl"; fi ;;
  video) grep "\"$id\"" "$here/search.jsonl" ;;
  download)
    if [ "$id" = "failfailfai" ]; then echo "ERROR: [youtube] $id: Video unavailable" >&2; exit 1; fi
    echo "{\"id\": \"$id\", \"ext\": \"webm\", \"filesize\": 300000, \"duration\": 200}" > "$info.info.json"
    sleep 0.3
    head -c 300000 /dev/zero > "${out%.%(ext)s}.webm"
    ;;
esac
"#;

fn search_lines() -> String {
    [
        json!({ "id": "gAjR4_CbPpQ", "title": "Daft Punk - Harder, Better, Faster, Stronger (Official Video)", "channel": "Daft Punk", "duration": 225.0 }),
        json!({ "id": "liveliveliv", "title": "Daft Punk - Harder Better Faster Stronger (Live)", "channel": "Daft Punk", "duration": 330.0 }),
        json!({ "id": "streamnowww", "title": "lofi radio", "channel": "Lofi Girl", "live_status": "is_live" }),
        json!({ "id": "failfailfai", "title": "Someone - Broken Upload", "channel": "Someone", "duration": 200.0 }),
        json!({ "id": "okokokokoko", "title": "Someone - Fine Upload", "channel": "Someone", "duration": 200.0 }),
    ]
    .iter()
    .map(|v| v.to_string())
    .collect::<Vec<_>>()
    .join("\n")
        + "\n"
}

struct World {
    base: String,
    pool: sqlx::SqlitePool,
    state: Arc<flux_server::AppState>,
    seen: Shared,
    voice: String,
    /// name -> (user id, token)
    people: HashMap<&'static str, (String, String)>,
    dir: std::path::PathBuf,
    cut: Arc<AtomicBool>,
}

impl World {
    fn token(&self, name: &str) -> &str {
        &self.people[name].1
    }

    async fn call(&self, name: &str, method: reqwest::Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = reqwest::Client::new()
            .request(method, format!("{}/api{path}", self.base))
            .bearer_auth(self.token(name));
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = StatusCode::from_u16(response.status().as_u16()).unwrap();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn get(&self, name: &str, path: &str) -> (StatusCode, Value) {
        self.call(name, reqwest::Method::GET, path, None).await
    }

    async fn post(&self, name: &str, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(name, reqwest::Method::POST, path, Some(body)).await
    }

    async fn add(&self, name: &str, source: &str, id: &str, play_now: bool) -> (StatusCode, Value) {
        let path = format!("/music/rooms/{}/queue", self.voice);
        self.post(name, &path, json!({ "source": source, "id": id, "playNow": play_now })).await
    }

    async fn control(&self, name: &str, body: Value) -> (StatusCode, Value) {
        self.post(name, &format!("/music/rooms/{}/control", self.voice), body).await
    }

    async fn stream_url(&self, name: &str, entry_id: &str, quality: &str) -> (StatusCode, Value) {
        let path = format!("/music/rooms/{}/stream", self.voice);
        self.post(name, &path, json!({ "entryId": entry_id, "quality": quality })).await
    }

    /// The room once its current track has a start: a library track's Opus copy made.
    async fn started(&self, name: &str) -> Value {
        for _ in 0..60 {
            let (_, room) = self.get(name, &format!("/music/rooms/{}", self.voice)).await;
            if room["current"]["startedAt"].is_i64() {
                return room;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the track never started");
    }

    /// What ffmpeg was asked to make.
    fn ffmpeg_log(&self) -> String {
        std::fs::read_to_string(self.dir.join("ffmpeg.log")).unwrap_or_default()
    }

    /// Joins the voice channel on a fresh gateway connection, with what the join sent read.
    async fn join(&self, name: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, self.token(name)).await;
        drain_messages(&mut ws).await;
        send_json(&mut ws, &json!({"type": "voice_state_update", "channelId": self.voice, "action": "join", "e2ee": 1})).await;
        for _ in 0..20 {
            let Some(event) = recv_json(&mut ws).await else { break };
            if event["type"] == "music_state" {
                return ws;
            }
        }
        panic!("{name} heard no music state on joining");
    }
}

async fn world_with(budget_kbps: u32) -> World {
    world_of(budget_kbps, false, None).await
}

/// A world whose server starts without having read the library: its first read runs as it
/// starts, against a Jellyfin set up by `setup`.
async fn world_unread(setup: fn(&mut Seen)) -> World {
    world_of(10_000, false, Some(setup)).await
}

/// A world whose server makes copies (Opus for everyone, CD-quality for lossless listeners).
async fn world_with_copies(budget_kbps: u32) -> World {
    world_of(budget_kbps, true, None).await
}

async fn world_of(budget_kbps: u32, copies: bool, unread: Option<fn(&mut Seen)>) -> World {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    world_at(listener, budget_kbps, copies, unread, |_| {}).await
}

/// The same behind `listener`, its config as `set_up` leaves it.
async fn world_at(
    listener: tokio::net::TcpListener,
    budget_kbps: u32,
    copies: bool,
    unread: Option<fn(&mut Seen)>,
    set_up: impl FnOnce(&mut flux_server::config::Config),
) -> World {
    let (services, seen) = fake_services().await;
    let dir = std::env::temp_dir().join(format!("flux-music-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let yt_dlp = dir.join("yt-dlp");
    std::fs::write(&yt_dlp, FAKE_YT_DLP).unwrap();
    std::fs::write(dir.join("search.jsonl"), search_lines()).unwrap();
    let ffmpeg = dir.join("ffmpeg");
    std::fs::write(&ffmpeg, if copies { FAKE_FFMPEG } else { NO_FFMPEG }).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&yt_dlp, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut config = flux_server::config::Config {
        upload_dir: dir.join("uploads").to_string_lossy().into(),
        jellyfin_url: Some(services.clone()),
        jellyfin_token: Some(TOKEN.into()),
        athion_books_url: Some(services.clone()),
        musicbrainz_url: services.clone(),
        music_upload_kbps: budget_kbps,
        yt_dlp: Some(yt_dlp.to_string_lossy().into()),
        ffmpeg: Some(ffmpeg.to_string_lossy().into()),
        livekit_url: services.replace("http://", "ws://"),
        livekit_api_key: "music-test-key".into(),
        livekit_api_secret: "music-test-secret-that-is-long-enough".into(),
        public_url: "http://flux.test".into(),
        ..common::test_config()
    };
    set_up(&mut config);
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), config);
    match unread {
        Some(setup) => setup(&mut seen.lock().unwrap()),
        None => {
            if let Some(library) = &state.music.library {
                library.refresh(Duration::ZERO).await.unwrap();
            }
        }
    }
    state.music.ffmpeg.check().await;
    flux_server::music::start(state.clone());
    // A server that is `cut` off answers nothing of its own.
    let cut = Arc::new(AtomicBool::new(false));
    let app = flux_server::routes::build_router(state.clone()).layer(axum::middleware::from_fn({
        let cut = cut.clone();
        move |request: axum::extract::Request, next: axum::middleware::Next| {
            let cut = cut.load(Ordering::Relaxed);
            async move { if cut { StatusCode::BAD_GATEWAY.into_response() } else { next.run(request).await } }
        }
    }));
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let mut people = HashMap::new();
    for name in ["owner", "maya", "tim", "sam"] {
        people.insert(name, common::create_test_user(&pool, name).await);
    }
    let server_id = common::create_test_server(&pool, &people["owner"].0, "Home").await;
    for name in ["maya", "tim", "sam"] {
        common::add_member(&pool, &people[name].0, &server_id, "member").await;
    }
    let voice = common::create_voice_channel(&pool, &server_id, "Lounge").await;
    World { base, pool, state, seen, voice, people, dir, cut }
}

async fn world() -> World {
    world_with(10_000).await
}

/// Waits for the next `music_state` on a connection.
async fn next_state(ws: &mut WsStream) -> Value {
    for _ in 0..40 {
        if let Some(event) = recv_json(ws).await {
            if event["type"] == "music_state" {
                return event["state"].clone();
            }
        }
    }
    panic!("no music state came");
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[tokio::test]
async fn music_is_only_for_the_people_in_the_room() {
    let w = world().await;
    let room = format!("/music/rooms/{}", w.voice);
    // Maya is a member of the server but not in the room.
    for (method, path, body) in [
        (reqwest::Method::GET, room.clone(), None),
        (reqwest::Method::GET, format!("{room}/search?q=daft"), None),
        (reqwest::Method::GET, format!("{room}/youtube?q=daft"), None),
        (reqwest::Method::POST, format!("{room}/queue"), Some(json!({ "source": "library", "id": "t1" }))),
        (reqwest::Method::POST, format!("{room}/control"), Some(json!({ "action": "pause" }))),
        (reqwest::Method::POST, format!("{room}/stream"), Some(json!({ "entryId": "x", "quality": "lossless" }))),
        (reqwest::Method::POST, format!("{room}/request"), Some(json!({ "entryId": "x" }))),
    ] {
        let (status, body) = w.call("maya", method, &path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
        assert_eq!(body["error"], "Join the room to play music in it");
    }
    let _maya = w.join("maya").await;
    let (status, state) = w.get("maya", &room).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((state["library"].as_bool(), state["requests"].as_bool()), (Some(true), Some(true)));
    // No session at all: 401.
    let anonymous = reqwest::get(format!("{}/api{room}", w.base)).await.unwrap();
    assert_eq!(anonymous.status(), 401);
}

#[tokio::test]
async fn search_finds_library_tracks_by_any_words_and_says_what_they_are() {
    let w = world().await;
    let _maya = w.join("maya").await;
    let (status, found) = w.get("maya", &format!("/music/rooms/{}/search?q=daft%20punk%20harder", w.voice)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(found["status"], "ok");
    let tracks = found["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0]["id"], "t1");
    assert_eq!(tracks[0]["artist"], "Daft Punk");
    assert_eq!(tracks[0]["quality"], json!({ "codec": "flac", "lossless": true, "bitDepth": 16, "sampleRate": 44100, "channels": 2 }));
    assert_eq!(tracks[0]["art"], "http://flux.test/api/music/art/al1");
    let long = "x".repeat(201);
    let (status, _) = w.get("maya", &format!("/music/rooms/{}/search?q={long}", w.voice)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // The index was read as the flux user, with the fields Volumes reads, a page at a time.
    let asked = w.seen.lock().unwrap().requests.clone();
    assert!(asked.iter().any(|r| r.starts_with("/Users/flux-user/Items?") && r.contains("IncludeItemTypes=Audio") && r.contains("Limit=1000") && r.contains("StartIndex=0")), "{asked:?}");
}

/// The library's answer to a search, once its status is `want` (within three seconds).
async fn search_until(w: &World, want: &str) -> Value {
    let path = format!("/music/rooms/{}/search?q=daft%20punk%20harder", w.voice);
    for _ in 0..60 {
        let (_, found) = w.get("maya", &path).await;
        if found["status"] == want {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the library never said {want}");
}

#[tokio::test]
async fn the_library_says_it_is_loading_until_its_first_read_is_done() {
    let w = world_unread(|seen| seen.items_delay_ms = 600).await;
    let _maya = w.join("maya").await;
    let path = format!("/music/rooms/{}/search?q=daft%20punk%20harder", w.voice);
    let (_, found) = w.get("maya", &path).await;
    assert_eq!((found["status"].as_str(), found["tracks"].as_array().map(Vec::len)), (Some("loading"), Some(0)));
    let found = search_until(&w, "ok").await;
    assert_eq!(found["tracks"][0]["id"], "t1");
}

#[tokio::test]
async fn a_library_that_cant_be_read_says_so_until_a_read_works() {
    let w = world_unread(|seen| seen.items_down = true).await;
    let _maya = w.join("maya").await;
    search_until(&w, "unavailable").await;
    w.seen.lock().unwrap().items_down = false;
    w.state.music.library.as_ref().unwrap().refresh(Duration::ZERO).await.unwrap();
    let found = search_until(&w, "ok").await;
    assert_eq!(found["tracks"][0]["id"], "t1");
}

#[tokio::test]
async fn pages_are_read_four_at_a_time_and_the_index_is_kept_for_the_next_start() {
    let w = world_unread(|seen| {
        seen.extra_tracks = 4_500;
        seen.items_delay_ms = 100;
    })
    .await;
    let _maya = w.join("maya").await;
    search_until(&w, "ok").await;
    let library = w.state.music.library.as_ref().unwrap();
    assert_eq!(library.index().unwrap().tracks.len(), 4_504, "five pages, every track once");
    assert_eq!(w.seen.lock().unwrap().most_pages_at_once, 4);

    // A server started again has it at once, even with Jellyfin away, and reads it again later.
    let kept = w.dir.join("uploads").join("music-cache").join("library.json");
    // The index is searchable before its copy reaches the disk (written beside it, then renamed).
    for _ in 0..100 {
        if kept.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let again = flux_server::music::library::Library::new(reqwest::Client::new(), "http://127.0.0.1:9", TOKEN, Some(kept));
    let flux_server::music::library::Status::Ready(index) = again.status() else { panic!("not kept") };
    assert_eq!(index.tracks.len(), 4_504);
    assert_eq!(index.album_gain("al1"), Some(-7.0));
    let found = index.search("daft punk harder", 5);
    assert_eq!((found[0].id.as_str(), found[0].gain), ("t1", Some(-9.5)));
    assert!(again.refresh(Duration::from_secs(60)).await.is_err(), "it reads again rather than trusting the copy");
}

#[tokio::test]
async fn youtube_results_leave_out_songs_the_library_has_unless_linked() {
    let w = world().await;
    let _maya = w.join("maya").await;
    let (status, found) = w.get("maya", &format!("/music/rooms/{}/youtube?q=harder%20better", w.voice)).await;
    assert_eq!(status, StatusCode::OK);
    let ids: Vec<&str> = found["videos"].as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
    // The official video is the library's t1 (same song, a second longer); the live take is not,
    // and a live stream can't be played.
    assert_eq!(ids, ["liveliveliv", "failfailfai", "okokokokoko"]);
    assert_eq!(found["library"][0]["id"], "t1");
    assert_eq!(found["fromLink"], false);

    let link = "https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DgAjR4_CbPpQ";
    let (_, linked) = w.get("maya", &format!("/music/rooms/{}/youtube?q={link}", w.voice)).await;
    assert_eq!(linked["fromLink"], true);
    assert_eq!(linked["videos"][0]["id"], "gAjR4_CbPpQ", "a pasted link always shows its video");
    assert_eq!(linked["library"][0]["id"], "t1", "with the lossless copy beside it");
}

#[tokio::test]
async fn the_queue_and_its_controls_move_one_timeline_for_everyone() {
    let w = world().await;
    let mut maya = w.join("maya").await;
    let mut tim = w.join("tim").await;
    let mut sam = ws_connect(&w.base, w.token("sam")).await;
    drain_messages(&mut sam).await;
    drain_messages(&mut maya).await;
    let before = now_ms();
    let (status, state) = w.add("maya", "library", "t1", false).await;
    assert_eq!(status, StatusCode::OK);
    let started = state["current"]["startedAt"].as_i64().unwrap();
    assert!((before + 900..=now_ms() + 1100).contains(&started), "starts a second ahead");
    let entry = &state["current"]["entry"];
    assert_eq!((entry["source"].as_str(), entry["sourceId"].as_str()), (Some("library"), Some("t1")));
    assert_eq!(entry["quality"]["bitrate"], 1_000_000, "from the file itself");
    assert_eq!(entry["addedByName"], "maya");
    assert_eq!(state["current"]["startedBy"]["username"], "maya", "she started it, adding it to a quiet room");
    assert!(state["current"].get("toggled").is_none(), "nobody has paused it");
    // Tim hears the same state; Sam, in the server but not the call, hears nothing.
    let heard = next_state(&mut tim).await;
    assert_eq!(heard["current"]["startedAt"], started);
    assert_eq!(heard["current"]["startedBy"], state["current"]["startedBy"]);
    assert!(!drain_messages(&mut sam).await.iter().any(|m| m["type"] == "music_state"));

    let (_, state) = w.add("tim", "library", "t2", false).await;
    assert_eq!(state["queue"][0]["sourceId"], "t2");
    assert_eq!(state["queue"][0]["addedByName"], "tim");
    let current = state["current"]["entry"]["id"].as_str().unwrap().to_string();

    // Who paused and who resumed go to everyone with the state.
    let tim_id = state["queue"][0]["addedBy"].clone();
    let (_, state) = w.control("tim", json!({ "action": "pause" })).await;
    assert!(state["current"]["startedAt"].is_null());
    assert_eq!(state["current"]["toggled"], json!({ "paused": true, "by": { "userId": tim_id, "username": "tim" } }));
    let heard = loop {
        let heard = next_state(&mut maya).await;
        if heard["current"]["toggled"].is_object() {
            break heard;
        }
    };
    assert_eq!(heard["current"]["toggled"], state["current"]["toggled"]);
    let paused_at = state["current"]["pausedAt"].as_i64().unwrap();
    let (_, state) = w.control("maya", json!({ "action": "play" })).await;
    let resumed = state["current"]["startedAt"].as_i64().unwrap();
    assert!((resumed + paused_at - now_ms()).abs() < 600, "resumes where it paused");
    assert_eq!(state["current"]["toggled"]["paused"], false);
    assert_eq!(state["current"]["toggled"]["by"]["username"], "maya");
    assert_eq!(state["current"]["startedBy"]["username"], "maya", "still started by maya");
    let (_, state) = w.control("maya", json!({ "action": "seek", "positionMs": 60_000 })).await;
    let position = now_ms() + 300 - state["current"]["startedAt"].as_i64().unwrap();
    assert!((position - 60_000).abs() < 300, "{position}");

    // Two skips meant for the same track: the second finds the track changed.
    let (status, state) = w.control("maya", json!({ "action": "skip", "entryId": current })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state["current"]["entry"]["sourceId"], "t2");
    assert_eq!(state["current"]["entry"]["addedByName"], "tim", "tim queued it");
    assert_eq!(state["current"]["startedBy"]["username"], "maya", "maya's skip started it");
    assert!(state["current"].get("toggled").is_none(), "a new track starts with no pauses");
    let (status, body) = w.control("tim", json!({ "action": "skip", "entryId": current })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "The track changed meanwhile");
    let (status, _) = w.control("tim", json!({ "action": "rewind" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = w.control("tim", json!({ "action": "seek" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Anyone in the room takes out anything; the current entry goes like a skip.
    let (_, state) = w.add("tim", "library", "t3", false).await;
    let queued = state["queue"][0]["id"].as_str().unwrap().to_string();
    let (status, state) = w.call("maya", reqwest::Method::DELETE, &format!("/music/rooms/{}/queue/{queued}", w.voice), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(state["queue"].as_array().unwrap().is_empty());
    let (status, _) = w.call("maya", reqwest::Method::DELETE, &format!("/music/rooms/{}/queue/{queued}", w.voice), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = w.add("tim", "library", "not-a-track", false).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_person_queues_fifty_tracks_at_most() {
    let w = world().await;
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t1", false).await;
    for _ in 0..50 {
        assert_eq!(w.add("maya", "library", "t2", false).await.0, StatusCode::OK);
    }
    let (status, body) = w.add("maya", "library", "t2", false).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "You have 50 tracks waiting already");
}

/// Streams a URL (on `PUBLIC_URL`, which is the test server) with an optional Range; returns the
/// status, the content range and the body.
async fn fetch(w: &World, url: &str, range: Option<&str>) -> (u16, Option<String>, Vec<u8>) {
    let url = url.replace("http://flux.test", &w.base);
    let mut request = reqwest::Client::new().get(url);
    if let Some(range) = range {
        request = request.header("range", range);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let content_range = response.headers().get("content-range").map(|v| v.to_str().unwrap().to_string());
    (status, content_range, response.bytes().await.unwrap().to_vec())
}

#[tokio::test]
async fn streams_carry_only_the_rooms_current_and_next_tracks_to_its_people() {
    let w = world().await;
    let _maya = w.join("maya").await;
    let tim = w.join("tim").await;
    let (_, state) = w.add("maya", "library", "t1", false).await;
    let current = state["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, state) = w.add("maya", "library", "t2", false).await;
    let next = state["queue"][0]["id"].as_str().unwrap().to_string();
    let (_, state) = w.add("maya", "library", "t3", false).await;
    let later = state["queue"][1]["id"].as_str().unwrap().to_string();
    let bytes = file_bytes();

    // The current track: the original file, the listener's range passed on.
    let (status, given) = w.stream_url("tim", &current, "lossless").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((given["quality"].as_str(), given["codec"].as_str(), given["lossless"].as_bool()), (Some("lossless"), Some("flac"), Some(true)));
    let url = given["url"].as_str().unwrap().to_string();
    assert!(url.starts_with("http://flux.test/api/music/stream/"));
    let (status, content_range, body) = fetch(&w, &url, Some("bytes=1000-1999")).await;
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 1000-1999/2000000")));
    assert_eq!(body, bytes[1000..2000]);
    assert!(w.seen.lock().unwrap().requests.iter().any(|r| r.starts_with("/Audio/t1/stream?") && r.contains("static=true")));

    // The next track: only its first fifteen seconds (here the 256 KB floor).
    let (_, given) = w.stream_url("tim", &next, "lossless").await;
    let next_url = given["url"].as_str().unwrap().to_string();
    let (status, content_range, body) = fetch(&w, &next_url, Some("bytes=0-")).await;
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 0-262143/2000000")));
    assert_eq!(body.len(), 262_144);
    // Past its first seconds, a preload's request waits until its track is up.
    let past_head = tokio::spawn({
        let url = next_url.replace("http://flux.test", &w.base);
        async move {
            let response = reqwest::Client::new().get(url).header("range", "bytes=300000-300099").send().await.unwrap();
            let range = response.headers().get("content-range").map(|v| v.to_str().unwrap().to_string());
            (response.status().as_u16(), range, response.bytes().await.unwrap().to_vec())
        }
    });
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!past_head.is_finished(), "it waits while the track is next");

    // Tracks further down can't be streamed yet.
    let (status, _) = w.stream_url("tim", &later, "lossless").await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A URL is the listener's own: changed, it is refused.
    let mut forged = url.clone();
    forged.pop();
    assert_eq!(fetch(&w, &forged, None).await.0, 401);

    // Once the track is no longer up, its URL is gone; the waiting request of the next one gets
    // its bytes.
    w.control("maya", json!({ "action": "skip" })).await;
    assert_eq!(fetch(&w, &url, Some("bytes=0-99")).await.0, 410);
    let (status, content_range, body) = past_head.await.unwrap();
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 300000-300099/2000000")));
    assert_eq!(body, bytes[300_000..300_100]);
    // The next track became current: its URL now gives the whole file.
    let (status, content_range, _) = fetch(&w, &next_url, Some("bytes=1900000-")).await;
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 1900000-1999999/2000000")));

    // Someone who left the room can't stream.
    drop(tim);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fetch(&w, &next_url, Some("bytes=0-99")).await.0, 403);
}

#[tokio::test]
async fn everyone_hears_opus_256_made_once_from_the_original() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    let _tim = w.join("tim").await;
    let (_, state) = w.add("maya", "library", "t1", false).await;
    assert_eq!(state["current"]["loading"], true, "waits for its Opus copy");
    let room = w.started("maya").await;
    let current = room["current"]["entry"]["id"].as_str().unwrap().to_string();
    for name in ["maya", "tim"] {
        let (_, given) = w.stream_url(name, &current, "opus").await;
        assert_eq!((given["quality"].as_str(), given["codec"].as_str(), given["bitrate"].as_u64(), given["lossless"].as_bool()), (Some("opus"), Some("opus"), Some(256_000), Some(false)));
        assert!(given["reason"].is_null());
        // The copy goes out by range like any file.
        let (status, content_range, body) = fetch(&w, given["url"].as_str().unwrap(), Some("bytes=100-199")).await;
        assert_eq!((status, content_range.as_deref(), body.len()), (206, Some("bytes 100-199/2000000"), 100));
    }
    let made = w.ffmpeg_log();
    assert_eq!(made.matches("libopus").count(), 1, "one copy for everyone: {made}");
    for part in ["-i pipe:0", "-b:a 256k", "osr=48000", "ochl=stereo", "-application audio", "-f ogg"] {
        assert!(made.contains(part), "{made}");
    }
    let asked = w.seen.lock().unwrap().requests.clone();
    assert!(asked.iter().any(|r| r.starts_with("/Audio/t1/stream?") && r.contains("static=true")), "the copy is made from the original file");
}

#[tokio::test]
async fn lossless_goes_to_as_many_as_the_upload_budget_allows_then_opus() {
    // 1.5 Mbps, streams sent at 1.25 times their rate: one lossless listener of a 1 Mbps file.
    let w = world_with_copies(1_500).await;
    let _maya = w.join("maya").await;
    let _tim = w.join("tim").await;
    w.add("maya", "library", "t1", false).await;
    let room = w.started("maya").await;
    let current = room["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, maya) = w.stream_url("maya", &current, "lossless").await;
    assert_eq!((maya["quality"].as_str(), maya["codec"].as_str(), maya["bitrate"].as_u64()), (Some("lossless"), Some("flac"), Some(1_000_000)));
    let (_, tim) = w.stream_url("tim", &current, "lossless").await;
    assert_eq!((tim["quality"].as_str(), tim["reason"].as_str(), tim["codec"].as_str()), (Some("opus"), Some("budget"), Some("opus")));
    let (_, maya_again) = w.stream_url("maya", &current, "lossless").await;
    assert_eq!(maya_again["quality"], "lossless", "a listener keeps their place");
    // CD-quality FLAC goes out as it is: its frames copied to the server's disk, served by range.
    let (status, content_range, body) = fetch(&w, maya["url"].as_str().unwrap(), Some("bytes=0-99")).await;
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 0-99/2000000")));
    assert_eq!(body, file_bytes()[..100]);
    assert!(w.ffmpeg_log().contains("-c:a copy -strict -2 -f mp4"), "{}", w.ffmpeg_log());

    // A player that can't play Ogg Opus (WebKit before Safari 18.4) gets lossless anyway.
    let _sam = w.join("sam").await;
    let path = format!("/music/rooms/{}/stream", w.voice);
    let (_, sam) = w.post("sam", &path, json!({ "entryId": current, "quality": "opus", "canOpus": false })).await;
    assert_eq!((sam["quality"].as_str(), sam["reason"].as_str()), (Some("lossless"), None));
}

#[tokio::test]
async fn hi_res_goes_to_lossless_listeners_as_dithered_cd_quality_flac() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t1", false).await;
    let room = w.started("maya").await;
    let current = room["current"]["entry"]["id"].as_str().unwrap().to_string();
    // Maya chooses lossless: from then on the room's next hi-res track gets its CD copy ahead.
    w.stream_url("maya", &current, "lossless").await;
    let (_, state) = w.add("maya", "library", "t3", false).await;
    let next = state["queue"][0]["id"].as_str().unwrap().to_string();
    let mut made_ahead = false;
    for _ in 0..40 {
        if w.ffmpeg_log().contains("-c:a flac") {
            made_ahead = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(made_ahead, "the next track's CD copy is made ahead: {}", w.ffmpeg_log());
    let made = w.ffmpeg_log();
    for part in ["osr=48000", "osf=s16", "dither_method=triangular_hp", "ochl=stereo", "-c:a flac", "-f mp4"] {
        assert!(made.contains(part), "{made}");
    }
    let (_, given) = w.stream_url("maya", &next, "lossless").await;
    assert_eq!((given["quality"].as_str(), given["codec"].as_str(), given["lossless"].as_bool()), (Some("lossless"), Some("flac"), Some(true)));
    // 1 Mbps of 24-bit 96 kHz is about a third of that at 16 bits and 48 kHz.
    assert_eq!(given["bitrate"], 333_333);
    // The next track's first seconds, from the copy.
    let (status, content_range, _) = fetch(&w, given["url"].as_str().unwrap(), Some("bytes=0-99")).await;
    assert_eq!((status, content_range.as_deref()), (206, Some("bytes 0-99/2000000")));
}

#[tokio::test]
async fn a_screen_share_puts_lossless_listeners_on_opus_meanwhile() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t1", false).await;
    let room = w.started("maya").await;
    assert_eq!(room["share"], false);
    let current = room["current"]["entry"]["id"].as_str().unwrap().to_string();
    w.seen.lock().unwrap().sharing = true;
    assert!(w.state.music.share.refresh().await, "the share is news");
    let (_, room) = w.get("maya", &format!("/music/rooms/{}", w.voice)).await;
    assert_eq!(room["share"], true);
    let (_, given) = w.stream_url("maya", &current, "lossless").await;
    assert_eq!((given["quality"].as_str(), given["reason"].as_str()), (Some("opus"), Some("share")));
    w.seen.lock().unwrap().sharing = false;
    assert!(w.state.music.share.refresh().await);
    let (_, given) = w.stream_url("maya", &current, "lossless").await;
    assert_eq!((given["quality"].as_str(), given["reason"].as_str()), (Some("lossless"), None));
}

#[tokio::test]
async fn a_track_whose_copy_cant_be_made_plays_from_its_original() {
    let w = world_with_copies(10_000).await;
    std::fs::write(w.dir.join("ffmpeg-fails"), "").unwrap();
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t1", false).await;
    let room = w.started("maya").await;
    let current = room["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, given) = w.stream_url("maya", &current, "opus").await;
    assert_eq!((given["quality"].as_str(), given["codec"].as_str()), (Some("lossless"), Some("flac")));
    let (status, _, _) = fetch(&w, given["url"].as_str().unwrap(), Some("bytes=0-99")).await;
    assert_eq!(status, 206);
}

#[tokio::test]
async fn lossy_originals_go_out_as_they_are_and_gains_come_with_entries() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t4", false).await;
    // An MP3 needs no copy: it starts once it is measured.
    let state = w.started("maya").await;
    let current = state["current"]["entry"]["id"].as_str().unwrap().to_string();
    for quality in ["opus", "lossless"] {
        let (_, given) = w.stream_url("maya", &current, quality).await;
        assert_eq!((given["codec"].as_str(), given["lossless"].as_bool(), given["bitrate"].as_u64()), (Some("mp3"), Some(false), Some(320_000)));
    }
    assert!(!w.ffmpeg_log().contains("libopus"), "{}", w.ffmpeg_log());
}

/// A queued entry of the room once `ready` says it is, as `name` reads the room.
async fn queued_until(w: &World, name: &str, source_id: &str, ready: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..100 {
        let (_, room) = w.get(name, &format!("/music/rooms/{}", w.voice)).await;
        if let Some(entry) = room["queue"].as_array().unwrap().iter().find(|e| e["sourceId"] == source_id && ready(e)) {
            return entry.clone();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{source_id} never came ready")
}

#[tokio::test]
async fn every_track_is_measured_once_and_brought_to_minus_14_lufs() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    let mut tim = w.join("tim").await;
    let (_, state) = w.add("maya", "library", "t2", false).await;
    assert!(state["peakSafeGains"].as_bool().unwrap(), "gains are volume matching's");
    w.started("maya").await;
    // Until it is measured, a library track has Jellyfin's gain moved to -14 LUFS, turned down only.
    let (_, state) = w.add("maya", "library", "t1", false).await;
    assert_eq!(state["queue"][0]["gain"].as_f64(), Some(-5.5));
    // Its original, measured as Jellyfin sends it: -10 LUFS peaking at +0.5 comes down 4 dB; in
    // album order, the album's -11 LUFS (Jellyfin's -7 to -18) comes down 3.
    let library = queued_until(&w, "maya", "t1", |e| e["gain"].as_f64() == Some(-4.0)).await;
    assert_eq!((library["albumGain"].as_f64(), library["albumId"].as_str()), (Some(-3.0), Some("al1")));
    // YouTube's audio, measured once the server has it: -20 LUFS peaking at -5 comes up 4, not 6.
    w.get("maya", &format!("/music/rooms/{}/youtube?q=someone", w.voice)).await;
    drain_messages(&mut tim).await;
    let (_, state) = w.add("maya", "youtube", "okokokokoko", false).await;
    assert!(state["queue"][1]["gain"].is_null(), "not measured before the server has it");
    // A measurement that ends goes to everyone in the room, with the same gain for each.
    let mut sent = None;
    for _ in 0..10 {
        let state = next_state(&mut tim).await;
        sent = state["queue"].as_array().unwrap().iter().find(|e| e["sourceId"] == "okokokokoko").and_then(|e| e["gain"].as_f64());
        if sent.is_some() {
            break;
        }
    }
    assert_eq!(sent, Some(4.0));
    let video = queued_until(&w, "maya", "okokokokoko", |e| e["gain"].is_f64()).await;
    assert_eq!(video["gain"].as_f64(), Some(4.0));
    let measured = std::fs::read_to_string(w.dir.join("measured.log")).unwrap();
    assert_eq!(measured.matches("pipe:0").count(), 2, "each library track once, from its original: {measured}");
    assert_eq!(measured.matches("okokokokoko").count(), 1, "the video once, from the server's file: {measured}");
    assert!(measured.contains("ebur128=peak=true:framelog=verbose"), "{measured}");

    // Measured once for good: a server started again reads it back rather than measuring again.
    let again = std::sync::Arc::new(flux_server::music::loudness::Loudness::new(w.pool.clone(), w.state.music.ffmpeg.clone()));
    let level = again.level(flux_server::music::room::Source::Youtube, "okokokokoko", || {
        Some(flux_server::music::loudness::Input::File("/nowhere".into()))
    });
    assert_eq!(level, flux_server::music::loudness::Level::Measuring);
    for _ in 0..50 {
        if again.known(flux_server::music::room::Source::Youtube, "okokokokoko").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let kept = again.known(flux_server::music::room::Source::Youtube, "okokokokoko").unwrap();
    assert_eq!((kept.integrated, kept.true_peak), (-20.0, -5.0));
    assert_eq!(std::fs::read_to_string(w.dir.join("measured.log")).unwrap(), measured, "nothing measured again");
}

#[tokio::test]
async fn a_track_waits_for_its_measurement_so_it_plays_at_its_level_from_the_start() {
    let w = world_with_copies(10_000).await;
    let _maya = w.join("maya").await;
    std::fs::write(w.dir.join("measure-slow"), b"").unwrap();
    let (_, state) = w.add("maya", "library", "t4", false).await;
    assert_eq!(state["current"]["loading"], true, "an MP3 needs no copy, but it is measured first");
    let state = w.started("maya").await;
    assert_eq!(state["current"]["entry"]["gain"].as_f64(), Some(-4.0));
}

#[tokio::test]
async fn a_youtube_track_starts_once_the_server_has_it_and_a_broken_one_is_skipped() {
    let w = world().await;
    let mut maya = w.join("maya").await;
    w.get("maya", &format!("/music/rooms/{}/youtube?q=someone", w.voice)).await;
    let (status, state) = w.add("maya", "youtube", "okokokokoko", false).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state["current"]["loading"], true);
    assert_eq!(state["current"]["entry"]["title"], "Fine Upload");
    assert_eq!(state["current"]["entry"]["artist"], "Someone");
    assert_eq!(state["current"]["entry"]["art"], "https://i.ytimg.com/vi/okokokokoko/mqdefault.jpg");
    // The fetch lands; the room's clock starts the track a second later.
    let mut started = None;
    for _ in 0..20 {
        let state = next_state(&mut maya).await;
        if let Some(at) = state["current"]["startedAt"].as_i64() {
            started = Some(at);
            break;
        }
    }
    assert!(started.is_some(), "the track started");
    let entry = w.get("maya", &format!("/music/rooms/{}", w.voice)).await.1["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, given) = w.stream_url("maya", &entry, "lossless").await;
    let (status, content_range, body) = fetch(&w, given["url"].as_str().unwrap(), Some("bytes=100-199")).await;
    assert_eq!((status, content_range.as_deref(), body.len()), (206, Some("bytes 100-199/300000"), 100));

    // A video YouTube won't give is skipped with a line saying so.
    w.add("maya", "library", "t2", false).await;
    w.add("maya", "youtube", "failfailfai", true).await;
    let mut skipped = None;
    for _ in 0..30 {
        let state = next_state(&mut maya).await;
        if state["notice"]["text"].is_string() {
            skipped = Some(state);
            break;
        }
    }
    let state = skipped.expect("a notice came");
    assert_eq!(state["notice"]["text"], "Skipped Broken Upload: YouTube wouldn't give it");
    assert_eq!(state["current"]["entry"]["sourceId"], "t2");
    // A live stream is refused outright.
    let (status, body) = w.add("maya", "youtube", "streamnowww", false).await;
    assert_eq!((status, body["error"].as_str()), (StatusCode::BAD_REQUEST, Some("Live streams can't be played")));
    let (status, _) = w.add("maya", "youtube", "../../etc/x", false).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let _ = std::fs::remove_dir_all(&w.dir);
}

#[tokio::test]
async fn the_room_pauses_when_everyone_leaves_or_the_library_stops_answering() {
    let w = world().await;
    let maya = w.join("maya").await;
    let (_, state) = w.add("maya", "library", "t1", false).await;
    assert!(state["current"]["startedAt"].is_i64());
    drop(maya);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let stored: String = sqlx::query_scalar("SELECT state FROM music_rooms WHERE channel_id = ?")
        .bind(&w.voice)
        .fetch_one(&w.pool)
        .await
        .unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    assert!(stored["current"]["startedAt"].is_null() && stored["current"]["pausedAt"].is_i64(), "{stored}");
    assert_eq!(stored["current"]["toggled"], json!({ "paused": true }), "Flux paused it, not a person");

    let mut maya = w.join("maya").await;
    let (_, state) = w.control("maya", json!({ "action": "play" })).await;
    let current = state["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, given) = w.stream_url("maya", &current, "lossless").await;
    w.seen.lock().unwrap().audio_down = true;
    assert_eq!(fetch(&w, given["url"].as_str().unwrap(), Some("bytes=0-99")).await.0, 502);
    let mut heard = None;
    for _ in 0..10 {
        let state = next_state(&mut maya).await;
        if state["notice"].is_object() {
            heard = Some(state);
            break;
        }
    }
    let state = heard.unwrap();
    assert_eq!(state["notice"]["text"], "Paused: the library isn't answering");
    assert!(state["current"]["startedAt"].is_null(), "paused, not skipped through the queue");
}

#[tokio::test]
async fn admins_ask_for_a_youtube_songs_album_and_athion_books_files_it() {
    let w = world().await;
    let _owner = w.join("owner").await;
    let _maya = w.join("maya").await;
    w.get("owner", &format!("/music/rooms/{}/youtube?q=harder", w.voice)).await;
    let (_, state) = w.add("owner", "youtube", "gAjR4_CbPpQ", false).await;
    let entry = state["current"]["entry"]["id"].as_str().unwrap().to_string();
    let path = format!("/music/rooms/{}/request", w.voice);
    let (status, _) = w.post("maya", &path, json!({ "entryId": entry })).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "members don't");
    let (status, filed) = w.post("owner", &path, json!({ "entryId": entry })).await;
    assert_eq!(status, StatusCode::OK, "{filed}");
    assert_eq!(filed, json!({ "album": "Discovery", "artist": "Daft Punk", "state": "pending" }));
    let sent = w.seen.lock().unwrap().filed.clone();
    assert_eq!(sent, [(format!("Bearer {TOKEN}"), json!({ "spotify_album_id": "mb:rg-discovery" }))]);
    let (status, _) = w.post("owner", &path, json!({ "entryId": "nope" })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn covers_are_served_for_library_images_only() {
    let w = world().await;
    let ok = reqwest::get(format!("{}/api/music/art/al1?w=96", w.base)).await.unwrap();
    assert_eq!(ok.status(), 200);
    assert_eq!(ok.headers()["cache-control"], "public, max-age=86400");
    assert_eq!(ok.text().await.unwrap(), "cover of al1");
    let unknown = reqwest::get(format!("{}/api/music/art/some-movie-poster", w.base)).await.unwrap();
    assert_eq!(unknown.status(), 404);
}

#[tokio::test]
async fn the_music_outlives_a_restart() {
    let w = world().await;
    let _maya = w.join("maya").await;
    w.add("maya", "library", "t1", false).await;
    w.add("maya", "library", "t2", false).await;
    let rooms = flux_server::music::room::Rooms::new(w.pool.clone());
    assert_eq!(rooms.load().await.unwrap(), 1);
    let state = rooms.get(&w.voice).await;
    assert_eq!(state.current.unwrap().entry.source_id, "t1");
    assert_eq!(state.queue[0].source_id, "t2");
}

const PEER_KEY: &str = "the-key-the-two-test-servers-share-0123";

/// Two Flux servers: Noah's, which is main, and Trevor's, each with a Jellyfin of its own.
async fn two_servers(copies: bool) -> (World, World) {
    let listener = || tokio::net::TcpListener::bind("127.0.0.1:0");
    let (noah_at, trevor_at) = (listener().await.unwrap(), listener().await.unwrap());
    let url = |at: &tokio::net::TcpListener| format!("http://{}", at.local_addr().unwrap());
    let peer = |id: &str, name: &str, url: String| {
        flux_server::peers::Peer { id: id.into(), name: name.into(), url, key: PEER_KEY.into() }
    };
    let (noah, trevor) = (peer("noah", "Noah's", url(&noah_at)), peer("trevor", "Trevor's", url(&trevor_at)));
    let trevors = world_at(trevor_at, 10_000, copies, None, |config| {
        (config.server_id, config.server_name) = ("trevor".into(), "Trevor's".into());
        config.public_url = trevor.url.clone();
        config.main_server = Some("noah".into());
        config.peers = vec![noah];
    })
    .await;
    let noahs = world_at(noah_at, 10_000, copies, None, |config| {
        (config.server_id, config.server_name) = ("noah".into(), "Noah's".into());
        config.peers = vec![trevor];
    })
    .await;
    for _ in 0..50 {
        if noahs.state.music.remotes[0].up() {
            return (noahs, trevors);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the servers never spoke");
}

impl World {
    /// The owner has the room's (or, with `room` false, everyone's) music come from `server`.
    async fn music_from(&self, room: bool, server: Option<&str>) {
        let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
            .bind(&self.voice)
            .fetch_one(&self.pool)
            .await
            .unwrap();
        let path = if room { format!("/servers/{server_id}/channels/{}", self.voice) } else { format!("/servers/{server_id}") };
        let (status, answer) = self.call("owner", reqwest::Method::PATCH, &path, Some(json!({ "musicServer": server }))).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["musicServer"], json!(server));
    }

    fn audio_requests(&self) -> usize {
        self.seen.lock().unwrap().requests.iter().filter(|r| r.starts_with("/Audio/")).count()
    }
}

#[tokio::test]
async fn a_rooms_music_comes_from_the_server_admins_chose() {
    let (noah, trevor) = two_servers(true).await;
    let mut maya = noah.join("maya").await;
    let sam = noah.join("sam").await;
    let (_, list) = noah.get("maya", "/music/servers").await;
    assert_eq!(list, json!([{ "id": "noah", "name": "Noah's", "up": true }, { "id": "trevor", "name": "Trevor's", "up": true }]));
    let (_, room) = noah.get("maya", &format!("/music/rooms/{}", noah.voice)).await;
    assert_eq!((&room["server"], &room["library"]), (&json!("noah"), &json!(true)));
    drain_messages(&mut maya).await;
    noah.music_from(true, Some("trevor")).await;
    let told = next_state(&mut maya).await;
    assert_eq!((&told["server"], &told["library"], &told["requests"]), (&json!("trevor"), &json!(true), &json!(true)), "the room hears of it");

    // Its library is searched, its covers shown, its track played.
    let (_, found) = noah.get("maya", &format!("/music/rooms/{}/search?q=harder", noah.voice)).await;
    assert_eq!(found["status"], "ok");
    assert_eq!(found["tracks"][0]["art"], json!(format!("{}/api/music/art/al1", trevor.base)));
    let (status, state) = noah.add("maya", "library", "t1", false).await;
    assert_eq!(status, StatusCode::OK, "{state}");
    let entry = &state["current"]["entry"];
    assert_eq!((&entry["server"], &entry["addedByName"], &entry["title"]), (&json!("trevor"), &json!("maya"), &json!("Harder, Better, Faster, Stronger")));
    assert_eq!(entry["art"], json!(format!("{}/api/music/art/al1", trevor.base)));
    noah.add("maya", "library", "t2", false).await;
    let room = noah.started("maya").await;
    let (current, next) = (room["current"]["entry"]["id"].as_str().unwrap(), room["queue"][0]["id"].as_str().unwrap());
    // Measured there at -10 LUFS: 4 dB down.
    assert_eq!(room["current"]["entry"]["gain"], json!(-4.0));

    // Each listener streams it from there; this server's Jellyfin gives nothing.
    let (status, given) = noah.stream_url("sam", current, "opus").await;
    assert_eq!((status, &given["codec"]), (StatusCode::OK, &json!("opus")), "{given}");
    let url = given["url"].as_str().unwrap().to_string();
    assert!(url.starts_with(&format!("{}/api/music/stream/", trevor.base)), "{url}");
    let (status, range, body) = fetch(&noah, &url, Some("bytes=1000-1999")).await;
    assert_eq!((status, range.as_deref(), body.len()), (206, Some("bytes 1000-1999/2000000"), 1000));
    assert_eq!((noah.audio_requests(), trevor.audio_requests() > 0), (0, true));
    // The next one: its first seconds; the rest once it is up.
    let (_, given) = noah.stream_url("sam", next, "lossless").await;
    assert_eq!(given["codec"], "flac");
    let next_url = given["url"].as_str().unwrap().to_string();
    assert_eq!(fetch(&noah, &next_url, Some("bytes=0-")).await.1.as_deref(), Some("bytes 0-262143/2000000"));
    let rest = tokio::spawn(reqwest::Client::new().get(&next_url).header("range", "bytes=300000-300099").send());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!rest.is_finished(), "it waits while the track is next");
    noah.control("maya", json!({ "action": "skip" })).await;
    assert_eq!(rest.await.unwrap().unwrap().status(), 206);
    assert_eq!(fetch(&noah, &url, Some("bytes=0-99")).await.0, 410, "the skipped one is over");

    // Only for those in the room, and only as signed.
    let mut forged = next_url.clone();
    forged.pop();
    assert_eq!(fetch(&noah, &forged, None).await.0, 401);
    drop(sam);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fetch(&noah, &next_url, Some("bytes=0-99")).await.0, 403, "who left hears no more");
}

#[tokio::test]
async fn a_queue_keeps_its_tracks_when_the_choice_changes() {
    let (noah, trevor) = two_servers(false).await;
    let _maya = noah.join("maya").await;
    noah.music_from(false, Some("trevor")).await;
    let (_, state) = noah.add("maya", "library", "t1", false).await;
    assert_eq!(state["current"]["entry"]["server"], "trevor", "the community's default");
    noah.music_from(true, Some("noah")).await;
    let (_, state) = noah.add("maya", "library", "t2", false).await;
    assert_eq!((&state["server"], &state["queue"][0]["server"]), (&json!("noah"), &json!("noah")), "the room's own choice wins");
    noah.music_from(true, None).await;
    let (_, state) = noah.add("maya", "youtube", "okokokokoko", false).await;
    assert_eq!(state["queue"][1]["server"], "trevor");

    // Each plays from where it was added.
    noah.started("maya").await;
    for server in [&trevor, &noah, &trevor] {
        let mut room = json!(null);
        for _ in 0..100 {
            room = noah.get("maya", &format!("/music/rooms/{}", noah.voice)).await.1;
            if room["current"]["startedAt"].is_i64() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let (status, given) = noah.stream_url("maya", room["current"]["entry"]["id"].as_str().unwrap(), "opus").await;
        assert_eq!(status, StatusCode::OK, "{given}");
        let url = given["url"].as_str().unwrap();
        let own = if std::ptr::eq(server, &noah) { "http://flux.test" } else { trevor.base.as_str() };
        assert!(url.starts_with(own), "{url}");
        assert_eq!(fetch(&noah, url, Some("bytes=0-99")).await.0, 206);
        noah.control("maya", json!({ "action": "skip" })).await;
    }
}

#[tokio::test]
async fn a_music_server_that_is_away_says_so_and_its_music_pauses() {
    let (noah, trevor) = two_servers(false).await;
    let mut maya = noah.join("maya").await;
    noah.music_from(true, Some("trevor")).await;
    noah.add("maya", "library", "t1", false).await;
    let current = noah.started("maya").await["current"]["entry"]["id"].as_str().unwrap().to_string();

    // Its library fails a listener: main pauses the room, as it does for its own.
    let (_, given) = noah.stream_url("maya", &current, "lossless").await;
    trevor.seen.lock().unwrap().audio_down = true;
    assert_eq!(fetch(&noah, given["url"].as_str().unwrap(), Some("bytes=0-99")).await.0, 502);
    let paused = |state: &Value, why: &str| state["notice"]["text"] == why && state["current"]["pausedAt"].is_i64();
    let mut states = Vec::new();
    while !states.last().is_some_and(|s| paused(s, "Paused: the library isn't answering")) {
        assert!(states.len() < 20, "{states:?}");
        states.push(next_state(&mut maya).await);
    }
    trevor.seen.lock().unwrap().audio_down = false;
    let (_, state) = noah.control("maya", json!({ "action": "play" })).await;
    assert!(state["current"]["startedAt"].is_i64());
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(noah.state.music.rooms.get(&noah.voice).await.is_playing(), "said once, not for good");

    // The whole server is away: nothing new comes from it, and after a while the room pauses.
    trevor.cut.store(true, Ordering::Relaxed);
    let (_, found) = noah.get("maya", &format!("/music/rooms/{}/search?q=harder", noah.voice)).await;
    assert_eq!(found["status"], "unavailable");
    let (status, said) = noah.add("maya", "library", "t2", false).await;
    assert_eq!((status, &said["error"]), (StatusCode::BAD_GATEWAY, &json!("The music server Trevor's isn't answering")));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, list) = noah.get("maya", "/music/servers").await;
    assert_eq!(list[1]["up"], false);
    assert!(noah.state.music.rooms.get(&noah.voice).await.is_playing(), "its listeners may still reach it");
    tokio::time::sleep(Duration::from_secs(24)).await;
    let state = noah.state.music.rooms.get(&noah.voice).await;
    assert!(!state.is_playing());
    // The room's other server still plays.
    noah.music_from(true, Some("noah")).await;
    let (_, state) = noah.add("maya", "library", "t3", true).await;
    assert!(state["current"]["startedAt"].is_i64(), "{state}");
    // Back, it answers again within seconds.
    trevor.cut.store(false, Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert!(noah.state.music.remotes[0].up());
}

#[tokio::test]
async fn a_screen_share_and_the_upload_count_on_the_server_that_plays() {
    let (noah, trevor) = two_servers(true).await;
    let mut maya = noah.join("maya").await;
    noah.music_from(true, Some("trevor")).await;
    noah.add("maya", "library", "t1", false).await;
    let entry = noah.started("maya").await["current"]["entry"]["id"].as_str().unwrap().to_string();
    let (_, given) = noah.stream_url("maya", &entry, "lossless").await;
    assert_eq!(given["quality"], "lossless");
    // A share on main's own upload takes nothing from Trevor's; one on Trevor's does.
    noah.seen.lock().unwrap().sharing = true;
    tokio::time::sleep(Duration::from_millis(5500)).await;
    let (_, room) = noah.get("maya", &format!("/music/rooms/{}", noah.voice)).await;
    assert_eq!(room["share"], false);
    drain_messages(&mut maya).await;
    trevor.seen.lock().unwrap().sharing = true;
    let mut told = false;
    for _ in 0..70 {
        let (_, room) = noah.get("maya", &format!("/music/rooms/{}", noah.voice)).await;
        told = room["share"] == true;
        if told {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(told);
    let (_, given) = noah.stream_url("maya", &entry, "lossless").await;
    assert_eq!((&given["quality"], &given["reason"]), (&json!("opus"), &json!("share")));
}

#[tokio::test]
async fn a_server_that_isnt_main_answers_only_main() {
    let (noah, trevor) = two_servers(false).await;
    let http = reqwest::Client::new();
    // Nothing of the community is done there, by anyone.
    for path in ["/api/servers", "/api/auth/get-session", "/gateway?token=x", "/api/music/clock", "/api/upload"] {
        let answer = http.get(format!("{}{path}", trevor.base)).bearer_auth(trevor.token("owner")).send().await.unwrap();
        assert_eq!(answer.status(), 421, "{path}");
        let said: Value = answer.json().await.unwrap();
        assert_eq!((&said["reason"], &said["main"]), (&json!("not-main"), &json!(noah.base)), "{path}");
    }
    // What main asks takes main's key.
    let ask = |base: &str, key: &str| http.post(format!("{base}/api/peer/music/search")).bearer_auth(key).json(&json!({ "q": "harder" })).send();
    let answer = ask(&trevor.base, PEER_KEY).await.unwrap();
    assert_eq!(answer.status(), 200);
    assert_eq!(ask(&trevor.base, trevor.token("owner")).await.unwrap().status(), 401);
    assert_eq!(ask(&trevor.base, "").await.unwrap().status(), 401);
    assert_eq!(http.post(format!("{}/api/peer/music/sync", trevor.base)).json(&json!({ "rooms": [] })).send().await.unwrap().status(), 401);
    // Main itself takes no orders, not even with a key.
    assert_eq!(ask(&noah.base, PEER_KEY).await.unwrap().status(), 421);
}

#[tokio::test]
async fn only_admins_choose_the_music_server_and_only_one_there_is() {
    let (noah, _trevor) = two_servers(false).await;
    let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?").bind(&noah.voice).fetch_one(&noah.pool).await.unwrap();
    let patch = |name: &'static str, path: String, server: Value| {
        let noah = &noah;
        async move { noah.call(name, reqwest::Method::PATCH, &path, Some(json!({ "musicServer": server }))).await.0 }
    };
    let (room, community) = (format!("/servers/{server_id}/channels/{}", noah.voice), format!("/servers/{server_id}"));
    for path in [&room, &community] {
        assert_eq!(patch("maya", path.clone(), json!("trevor")).await, StatusCode::FORBIDDEN);
        assert_eq!(patch("owner", path.clone(), json!("nobody")).await, StatusCode::BAD_REQUEST);
        assert_eq!(patch("owner", path.clone(), json!("trevor")).await, StatusCode::OK);
    }
    let details: Vec<String> = sqlx::query_scalar("SELECT details FROM audit_log ORDER BY rowid").fetch_all(&noah.pool).await.unwrap();
    let change = json!({ "musicServer": { "from": null, "to": "Trevor's" } });
    assert!(details.iter().filter(|d| serde_json::from_str::<Value>(d).unwrap() == change).count() == 2, "{details:?}");
}
