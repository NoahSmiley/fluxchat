//! YouTube through yt-dlp: search, and each video's audio fetched once by the server into
//! `UPLOAD_DIR/music-cache/youtube`, where every listener streams it from. Fetching tries the
//! visionos player client first: it hands out audio at once, where the default clients make the
//! download wait out an ad (about 9 s against 3.4 s for a song, measured 2026-12-07). yt-dlp
//! needs to be current and, for YouTube's JavaScript challenges, Deno (the Docker image has
//! both, and the server updates yt-dlp daily).

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use serde_json::Value;
use tokio::process::Command;
use tokio::sync::{watch, Semaphore};

use super::matching;

/// yt-dlp processes at once, searches and fetches together.
const AT_ONCE: usize = 3;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(15);
/// A fetch that has written nothing for this long is given up.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// The longest video played, and the most results a search keeps.
pub const MAX_DURATION_MS: u64 = 3 * 3600 * 1000;
const SEARCH_RESULTS: usize = 8;
/// How long search results are remembered for adding to a queue.
const REMEMBER: Duration = Duration::from_secs(3600);
/// The cache's size, and how long a file nobody played is kept.
pub const CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const CACHE_AGE: Duration = Duration::from_secs(7 * 86_400);
/// Audio only: Opus first (both webviews play WebM Opus), then AAC, then a small muxed video when
/// YouTube offers no audio-only format at all.
const FORMAT: &str = "bestaudio[acodec=opus]/bestaudio[ext=m4a]/bestaudio/best[height<=480]";

/// yt-dlp next to the server binary (or up to two directories above it, which covers
/// `target/debug`), else whichever is on PATH. `YT_DLP` names another.
pub static YT_DLP: LazyLock<PathBuf> = LazyLock::new(|| {
    let beside_binary = std::env::current_exe().ok().and_then(|exe| {
        let dir = exe.parent()?.to_path_buf();
        dir.ancestors()
            .take(3)
            .flat_map(|d| [d.join("yt-dlp.exe"), d.join("yt-dlp")])
            .find(|candidate| candidate.exists())
    });
    beside_binary.unwrap_or_else(|| PathBuf::from("yt-dlp"))
});

/// A YouTube video as search and the queue show it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Video {
    pub id: String,
    pub title: String,
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub thumbnail: String,
    /// The song's artist and title as far as the video says (`matching::youtube_song`).
    #[serde(skip)]
    pub artist: String,
    #[serde(skip)]
    pub song: String,
    #[serde(skip)]
    pub live: bool,
}

/// Whether `id` can be a YouTube video id.
pub fn valid_id(id: &str) -> bool {
    id.len() == 11
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A video from one line of `yt-dlp --dump-json` (a flat search entry or a full extraction).
pub fn video_from_json(v: &Value) -> Option<Video> {
    let id = v["id"].as_str().filter(|id| valid_id(id))?.to_string();
    let title = v["title"].as_str().unwrap_or("Untitled").to_string();
    let channel = v["channel"]
        .as_str()
        .or_else(|| v["uploader"].as_str())
        .unwrap_or("")
        .to_string();
    let (artist, song) = matching::youtube_song(
        &title,
        &channel,
        v["artist"].as_str().or_else(|| v["creator"].as_str()),
        v["track"].as_str(),
    );
    Some(Video {
        duration_ms: v["duration"].as_f64().map(|s| (s * 1000.0) as u64),
        thumbnail: format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg"),
        live: v["live_status"].as_str().is_some_and(|s| s == "is_live" || s == "is_upcoming")
            || v["is_live"].as_bool() == Some(true),
        id,
        title,
        channel,
        artist,
        song,
    })
}

#[derive(Debug)]
pub enum YtError {
    /// yt-dlp is missing, failed or timed out; the text is for the log.
    Failed(String),
    TimedOut,
}

impl std::fmt::Display for YtError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Failed(why) => write!(f, "yt-dlp failed: {why}"),
            Self::TimedOut => write!(f, "yt-dlp timed out"),
        }
    }
}

/// How a fetch stands.
#[derive(Clone, Debug, PartialEq)]
pub enum FetchState {
    Fetching,
    /// On disk in full.
    Ready { path: PathBuf, size: u64, mime: &'static str },
    Failed(String),
}

fn mime(ext: &str) -> &'static str {
    match ext {
        "webm" => "audio/webm",
        "m4a" => "audio/mp4",
        "mp4" => "video/mp4",
        "ogg" | "opus" => "audio/ogg",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

pub struct YouTube {
    binary: PathBuf,
    slots: Arc<Semaphore>,
    dir: PathBuf,
    remembered: Mutex<HashMap<String, (Video, Instant)>>,
    fetches: Mutex<HashMap<String, watch::Receiver<FetchState>>>,
    ffmpeg: Arc<super::ffmpeg::Ffmpeg>,
    /// Measured gains by video id (None: not measurable).
    gains: Mutex<HashMap<String, Option<f32>>>,
}

impl YouTube {
    pub fn new(binary: PathBuf, cache_dir: PathBuf, ffmpeg: Arc<super::ffmpeg::Ffmpeg>) -> Self {
        Self {
            binary,
            slots: Arc::new(Semaphore::new(AT_ONCE)),
            dir: cache_dir,
            remembered: Mutex::default(),
            fetches: Mutex::default(),
            ffmpeg,
            gains: Mutex::default(),
        }
    }

    /// The gain that brings a fetched video's audio to -18 LUFS, in dB, once it is measured.
    pub fn gain(&self, id: &str) -> Option<f32> {
        if let Some(gain) = self.gains.lock().unwrap().get(id) {
            return *gain;
        }
        let done: Value = serde_json::from_slice(&std::fs::read(self.dir.join(format!("{id}.done"))).ok()?).ok()?;
        let gain = done["gain"].as_f64().map(|g| g as f32);
        self.gains.lock().unwrap().insert(id.to_string(), gain);
        gain
    }

    /// Runs yt-dlp with `args` and `target` after `--`, so a target starting with "-" is never
    /// an option, waiting its turn among the others.
    async fn run(&self, args: &[&str], target: &str, timeout: Duration) -> Result<std::process::Output, YtError> {
        let _slot = self.slots.acquire().await.map_err(|e| YtError::Failed(e.to_string()))?;
        let output = Command::new(&self.binary)
            .args(["--no-update", "--no-warnings"])
            .args(args)
            .arg("--")
            .arg(target)
            .kill_on_drop(true)
            .output();
        match tokio::time::timeout(timeout, output).await {
            Ok(Ok(output)) if output.status.success() => Ok(output),
            Ok(Ok(output)) => Err(YtError::Failed(tail(&output.stderr))),
            Ok(Err(e)) => Err(YtError::Failed(format!("yt-dlp not available: {e}"))),
            Err(_) => Err(YtError::TimedOut),
        }
    }

    /// Searches YouTube, or reads one video from a pasted link.
    pub async fn search(&self, query: &str) -> Result<Vec<Video>, YtError> {
        let target = if is_link(query) {
            query.to_string()
        } else {
            format!("ytsearch{SEARCH_RESULTS}:{query}")
        };
        let output = self
            .run(&["--dump-json", "--flat-playlist", "--playlist-items", "1:8"], &target, SEARCH_TIMEOUT)
            .await?;
        let videos: Vec<Video> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter_map(|v| video_from_json(&v))
            .take(SEARCH_RESULTS)
            .collect();
        self.remember(&videos);
        Ok(videos)
    }

    fn remember(&self, videos: &[Video]) {
        let mut remembered = self.remembered.lock().unwrap();
        remembered.retain(|_, (_, at)| at.elapsed() < REMEMBER);
        for video in videos {
            remembered.insert(video.id.clone(), (video.clone(), Instant::now()));
        }
    }

    /// A video searched for lately, else read from YouTube.
    pub async fn video(&self, id: &str) -> Result<Video, YtError> {
        if let Some((video, _)) = self.remembered.lock().unwrap().get(id) {
            return Ok(video.clone());
        }
        let output = self
            .run(&["--dump-json", "--skip-download"], &watch_url(id), SEARCH_TIMEOUT)
            .await?;
        let json: Value = serde_json::from_slice(&output.stdout).map_err(|e| YtError::Failed(e.to_string()))?;
        let video = video_from_json(&json).ok_or_else(|| YtError::Failed("no video in the answer".into()))?;
        self.remember(std::slice::from_ref(&video));
        Ok(video)
    }

    /// Where the audio of `id` stands, starting its fetch unless it is on disk, under way or has
    /// failed (see [`Self::fetch_again`]).
    pub fn fetch(self: &Arc<Self>, id: &str) -> watch::Receiver<FetchState> {
        self.fetch_with(id, false)
    }

    /// The same, trying a failed fetch again: someone added the video anew.
    pub fn fetch_again(self: &Arc<Self>, id: &str) -> watch::Receiver<FetchState> {
        self.fetch_with(id, true)
    }

    fn fetch_with(self: &Arc<Self>, id: &str, retry_failed: bool) -> watch::Receiver<FetchState> {
        let mut fetches = self.fetches.lock().unwrap();
        if let Some(rx) = fetches.get(id).filter(|rx| still_good(&rx.borrow(), retry_failed)) {
            return rx.clone();
        }
        let initial = self.on_disk(id).unwrap_or(FetchState::Fetching);
        let (tx, rx) = watch::channel(initial.clone());
        fetches.insert(id.to_string(), rx.clone());
        if initial == FetchState::Fetching {
            let this = Arc::clone(self);
            let id = id.to_string();
            tokio::spawn(async move {
                let state = this.download(&id).await.unwrap_or_else(|why| {
                    tracing::warn!("YouTube fetch of {id}: {why}");
                    FetchState::Failed(why)
                });
                let _ = tx.send(state);
            });
        }
        rx
    }

    /// The audio of `id` if a finished fetch left it on disk, touching it so the sweep keeps it.
    fn on_disk(&self, id: &str) -> Option<FetchState> {
        on_disk(&self.dir, id)
    }

    async fn download(&self, id: &str) -> Result<FetchState, String> {
        tokio::fs::create_dir_all(&self.dir).await.map_err(|e| e.to_string())?;
        // The fast client first; YouTube's default clients when it can't serve this video.
        let mut last = String::new();
        for client in [Some("youtube:player_client=visionos"), None] {
            match self.download_with(id, client).await {
                Ok(state) => return Ok(state),
                Err(why) => last = why,
            }
        }
        Err(last)
    }

    async fn download_with(&self, id: &str, extractor_args: Option<&str>) -> Result<FetchState, String> {
        let _slot = self.slots.acquire().await.map_err(|e| e.to_string())?;
        let info_path = self.dir.join(format!("{id}.info.json"));
        let _ = tokio::fs::remove_file(&info_path).await;
        let mut command = Command::new(&self.binary);
        command
            .args(["--no-update", "--no-warnings", "--no-playlist", "--no-part", "--no-mtime"])
            .args(["--fixup", "never", "--no-progress", "--quiet", "-f", FORMAT, "--write-info-json"])
            .arg("-o")
            .arg(format!("infojson:{}", self.dir.join(id).display()))
            .arg("-o")
            .arg(format!("{}.%(ext)s", self.dir.join(id).display()));
        if let Some(args) = extractor_args {
            command.args(["--extractor-args", args]);
        }
        let mut child = command
            .arg("--")
            .arg(watch_url(id))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("yt-dlp not available: {e}"))?;

        // The info file comes first; then the audio grows until yt-dlp exits.
        let mut media: Option<(PathBuf, String, Option<u64>)> = None;
        let mut last_size = 0;
        let mut last_growth = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                break status;
            }
            if media.is_none() {
                if let Ok(bytes) = tokio::fs::read(&info_path).await {
                    if let Ok(info) = serde_json::from_slice::<Value>(&bytes) {
                        let ext = info["ext"].as_str().unwrap_or("webm").to_string();
                        if info["duration"].as_f64().is_some_and(|s| s * 1000.0 > MAX_DURATION_MS as f64) {
                            return Err("longer than three hours".into());
                        }
                        let size = info["filesize"].as_u64();
                        media = Some((self.dir.join(format!("{id}.{ext}")), ext, size));
                    }
                }
            }
            let size = match &media {
                Some((path, ..)) => tokio::fs::metadata(path).await.map(|m| m.len()).unwrap_or(0),
                None => 0,
            };
            if size > last_size {
                last_size = size;
                last_growth = Instant::now();
            } else if last_growth.elapsed() > STALL_TIMEOUT {
                return Err("stalled".into());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        if !status.success() {
            let mut stderr = Vec::new();
            if let Some(mut pipe) = child.stderr.take() {
                use tokio::io::AsyncReadExt;
                let _ = pipe.read_to_end(&mut stderr).await;
            }
            return Err(tail(&stderr));
        }
        let (path, ext, expected) = media.ok_or("yt-dlp wrote no info file")?;
        let size = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?.len();
        if expected.is_some_and(|expected| expected != size) || size == 0 {
            return Err(format!("got {size} bytes of {expected:?}"));
        }
        // How loud it is, so it plays as loud as the library (whose gains Jellyfin measures).
        let gain = self.ffmpeg.loudness(&path).await.map(|lufs| super::ffmpeg::TARGET_LUFS - lufs);
        self.gains.lock().unwrap().insert(id.to_string(), gain);
        let done = serde_json::json!({ "ext": ext, "size": size, "gain": gain });
        tokio::fs::write(self.dir.join(format!("{id}.done")), done.to_string())
            .await
            .map_err(|e| e.to_string())?;
        let _ = tokio::fs::remove_file(&info_path).await;
        Ok(FetchState::Ready { path, size, mime: mime(&ext) })
    }

    /// Deletes what nobody played for [`CACHE_AGE`], then the oldest until the cache fits
    /// [`CACHE_BYTES`], and anything a crashed fetch left half written. Returns the files removed.
    pub fn sweep(&self) -> usize {
        sweep_dir(&self.dir, CACHE_BYTES, CACHE_AGE, &self.in_flight())
    }

    fn in_flight(&self) -> Vec<String> {
        self.fetches
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, rx)| *rx.borrow() == FetchState::Fetching)
            .map(|(id, _)| id.clone())
            .collect()
    }
}

/// The cache sweep over `dir` (see [`YouTube::sweep`]); `busy` are ids being fetched now.
pub fn sweep_dir(dir: &Path, max_bytes: u64, max_age: Duration, busy: &[String]) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut done: Vec<(String, PathBuf, PathBuf, u64, SystemTime)> = Vec::new();
    let mut strays = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let id = name.split('.').next().unwrap_or("").to_string();
        if busy.contains(&id) || name.ends_with(".done") {
            continue;
        }
        let marker = dir.join(format!("{id}.done"));
        let finished = std::fs::read(&marker)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|d| d["ext"].as_str().map(|ext| name == format!("{id}.{ext}")))
            .unwrap_or(false);
        match entry.metadata() {
            Ok(meta) if finished => done.push((id, path, marker, meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))),
            _ => strays.push(path),
        }
    }
    let mut removed = 0;
    for path in strays {
        if std::fs::remove_file(path).is_ok() {
            removed += 1;
        }
    }
    done.sort_by_key(|(.., modified)| *modified);
    let mut total: u64 = done.iter().map(|(_, _, _, size, _)| size).sum();
    for (_, path, marker, size, modified) in done {
        let old = modified.elapsed().unwrap_or_default() > max_age;
        if old || total > max_bytes {
            let _ = std::fs::remove_file(&marker);
            if std::fs::remove_file(&path).is_ok() {
                removed += 1;
                total -= size;
            }
        }
    }
    removed
}

/// Whether a remembered fetch still stands: not when its file is gone (the sweep took it), nor
/// a failure when asked to try again.
pub fn still_good(state: &FetchState, retry_failed: bool) -> bool {
    match state {
        FetchState::Ready { path, .. } => path.exists(),
        FetchState::Failed(_) => !retry_failed,
        FetchState::Fetching => true,
    }
}

/// A cached file of `dir` that a finished fetch left (its `<id>.done` marker names its extension and
/// size), touched so the sweep keeps it.
pub fn on_disk(dir: &Path, id: &str) -> Option<FetchState> {
    let done: Value = serde_json::from_slice(&std::fs::read(dir.join(format!("{id}.done"))).ok()?).ok()?;
    let ext = done["ext"].as_str()?;
    let path = dir.join(format!("{id}.{ext}"));
    let size = std::fs::metadata(&path).ok()?.len();
    if Some(size) != done["size"].as_u64() {
        return None;
    }
    touch(&path);
    Some(FetchState::Ready { path, size, mime: mime(ext) })
}

/// Marks a cached file as just used.
pub fn touch(path: &Path) {
    if let Ok(file) = std::fs::File::options().append(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

fn watch_url(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

fn is_link(query: &str) -> bool {
    query.contains("youtube.com/") || query.contains("youtu.be/")
}

/// The end of yt-dlp's error output, which says what went wrong.
pub fn tail(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let text = text.trim();
    let mut start = text.len().saturating_sub(300);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

impl YouTube {
    /// Logs which yt-dlp the music routes use, or warns that YouTube will fail.
    pub async fn log_version(&self) {
        match Command::new(&self.binary).arg("--version").output().await {
            Ok(output) if output.status.success() => {
                tracing::info!("yt-dlp found: {}", String::from_utf8_lossy(&output.stdout).trim());
            }
            _ => tracing::warn!("yt-dlp not found; YouTube will be unavailable"),
        }
    }

    /// Updates yt-dlp in place (`yt-dlp -U`): YouTube changes often enough to break a release
    /// within weeks. A copy that can't update itself (a package manager's) just says so.
    pub async fn update(&self) -> io::Result<()> {
        let run = Command::new(&self.binary).arg("-U").kill_on_drop(true).output();
        match tokio::time::timeout(Duration::from_secs(120), run).await {
            Ok(Ok(output)) => {
                let said = String::from_utf8_lossy(&output.stdout);
                tracing::info!("yt-dlp -U: {}", said.lines().last().unwrap_or("").trim());
                Ok(())
            }
            Ok(Err(e)) => Err(e),
            Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "yt-dlp -U timed out")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn video_ids_are_eleven_url_safe_characters() {
        assert!(valid_id("gAjR4_CbPpQ"));
        assert!(valid_id("-aBc_dEf-12"));
        assert!(!valid_id("gAjR4_CbPp"));
        assert!(!valid_id("gAjR4_CbPpQQ"));
        assert!(!valid_id("../../etc/p"));
        assert!(!valid_id("gAjR4 CbPpQ"));
    }

    #[test]
    fn search_lines_become_videos_with_the_song_they_name() {
        let v = video_from_json(&json!({
            "id": "gAjR4_CbPpQ", "title": "Daft Punk - Harder, Better, Faster, Stronger (Official Video)",
            "channel": "Daft Punk", "duration": 223.0,
        }))
        .unwrap();
        assert_eq!((v.artist.as_str(), v.duration_ms), ("Daft Punk", Some(223_000)));
        assert_eq!(v.thumbnail, "https://i.ytimg.com/vi/gAjR4_CbPpQ/mqdefault.jpg");
        assert!(!v.live);
        let live = video_from_json(&json!({ "id": "aaaaaaaaaaa", "title": "x", "live_status": "is_live" })).unwrap();
        assert!(live.live);
        assert!(video_from_json(&json!({ "id": "bad", "title": "x" })).is_none());
    }

    #[test]
    fn the_sweep_drops_old_files_then_the_oldest_past_the_cap_and_half_fetches() {
        let dir = std::env::temp_dir().join(format!("flux-yt-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let put = |id: &str, bytes: usize, age_secs: u64| {
            let path = dir.join(format!("{id}.webm"));
            std::fs::write(&path, vec![0u8; bytes]).unwrap();
            std::fs::write(dir.join(format!("{id}.done")), json!({ "ext": "webm", "size": bytes }).to_string()).unwrap();
            let file = std::fs::File::options().append(true).open(&path).unwrap();
            file.set_modified(SystemTime::now() - Duration::from_secs(age_secs)).unwrap();
        };
        put("aaaaaaaaaaa", 100, 10 * 86_400); // older than the age limit
        put("bbbbbbbbbbb", 100, 300); // the oldest of the rest
        put("ccccccccccc", 100, 200);
        put("ddddddddddd", 100, 100);
        std::fs::write(dir.join("eeeeeeeeeee.webm"), b"half").unwrap(); // no marker: a crashed fetch
        std::fs::write(dir.join("fffffffffff.webm"), b"busy").unwrap(); // being fetched now
        let removed = sweep_dir(&dir, 250, CACHE_AGE, &["fffffffffff".into()]);
        assert_eq!(removed, 3);
        let left: Vec<String> = {
            let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into()).collect();
            names.sort();
            names
        };
        assert_eq!(left, ["ccccccccccc.done", "ccccccccccc.webm", "ddddddddddd.done", "ddddddddddd.webm", "fffffffffff.webm"]);

        // A fetch remembered as done whose file the sweep took is fetched again.
        let ready = |id: &str| FetchState::Ready { path: dir.join(format!("{id}.webm")), size: 100, mime: "audio/webm" };
        assert!(still_good(&ready("ccccccccccc"), false));
        assert!(!still_good(&ready("bbbbbbbbbbb"), false));
        assert!(still_good(&FetchState::Failed("no".into()), false));
        assert!(!still_good(&FetchState::Failed("no".into()), true), "asked again, a failure is tried again");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
