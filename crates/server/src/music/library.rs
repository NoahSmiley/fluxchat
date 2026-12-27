//! The owner's music library, read from Jellyfin as one user of its own (`JELLYFIN_TOKEN`, a
//! non-admin user whose access is the Music library). Flux keeps an index of every track in
//! memory, rebuilt every [`REFRESH`], so search and matching never wait for Jellyfin; audio and
//! covers are fetched from Jellyfin when a listener asks for them. Clients never see Jellyfin,
//! its address or the token.
//!
//! The index is also kept on disk (`UPLOAD_DIR/music-cache/library.json`), so after a restart
//! search answers at once from the last read while the next one runs. Without it (the first
//! start), search says the library is loading until the first read is done: about 18 s for the
//! owner's 14,250 tracks, read four pages at a time.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use futures::{StreamExt, TryStreamExt};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, RANGE};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::matching;

/// How often the index is read again: new albums show up within this long.
pub const REFRESH: Duration = Duration::from_secs(10 * 60);
/// How soon a read is tried again when there is no index at all.
pub const RETRY: Duration = Duration::from_secs(30);
/// Tracks read per request, as Volumes reads them.
const PAGE: usize = 1000;
/// Pages read at once. Jellyfin answers about four at a time as fast as it can: on the owner's
/// 14,250 tracks, one at a time took 27 s, four 18 s, eight 19 s.
const PAGES_AT_ONCE: usize = 4;
const TIMEOUT: Duration = Duration::from_secs(60);

/// What the audio of a track is.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quality {
    /// `flac`, `alac`, `mp3`, `aac`, `opus` and so on, as Jellyfin's probe names it.
    pub codec: Option<String>,
    pub lossless: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_depth: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<u32>,
    /// Bits per second, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate: Option<u32>,
}

impl Quality {
    /// A lossless file a lossless listener gets as it is: FLAC at CD quality or below (16 bits at
    /// most, 48 kHz at most, stereo at most). Anything else gets a CD-quality copy.
    pub fn is_cd_flac(&self) -> bool {
        self.codec.as_deref() == Some("flac")
            && self.bit_depth.unwrap_or(16) <= 16
            && self.sample_rate.unwrap_or(44_100) <= 48_000
            && self.channels.unwrap_or(2) <= 2
    }
}

/// What a track is, as the index keeps it on disk.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    id: String,
    title: String,
    artists: Vec<String>,
    album: Option<String>,
    duration_ms: Option<u64>,
    quality: Quality,
    image: Option<String>,
    album_id: Option<String>,
    gain: Option<f32>,
}

/// The index as kept on disk.
#[derive(Serialize, Deserialize)]
struct Snapshot {
    tracks: Vec<Record>,
    album_gains: HashMap<String, f32>,
}

/// One track of the library.
#[derive(Clone, Debug)]
pub struct Track {
    pub id: String,
    pub title: String,
    /// Everyone credited: the track's artists, then the album artist.
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
    pub quality: Quality,
    /// The item whose primary image is the cover: the track's own, else its album's.
    pub image: Option<String>,
    pub album_id: Option<String>,
    /// Jellyfin's normalization gain for the track, in dB (to -18 LUFS).
    pub gain: Option<f32>,
    title_key: String,
    search_title: String,
    search_artists: String,
    search_album: String,
}

impl Track {
    fn from_record(r: Record) -> Track {
        Track {
            title_key: matching::title_key(&r.title),
            search_title: matching::normalize(&r.title),
            search_artists: matching::normalize(&r.artists.join(" ")),
            search_album: matching::normalize(r.album.as_deref().unwrap_or("")),
            id: r.id,
            title: r.title,
            artists: r.artists,
            album: r.album,
            duration_ms: r.duration_ms,
            quality: r.quality,
            image: r.image,
            album_id: r.album_id,
            gain: r.gain,
        }
    }

    fn record(&self) -> Record {
        Record {
            id: self.id.clone(),
            title: self.title.clone(),
            artists: self.artists.clone(),
            album: self.album.clone(),
            duration_ms: self.duration_ms,
            quality: self.quality.clone(),
            image: self.image.clone(),
            album_id: self.album_id.clone(),
            gain: self.gain,
        }
    }

    /// The artist line: the track's own credit, else the album artist.
    pub fn artist(&self) -> String {
        self.artists.first().cloned().unwrap_or_default()
    }
}

/// Every track, with what finds them fast.
#[derive(Default)]
pub struct Index {
    pub tracks: Vec<Track>,
    by_id: HashMap<String, usize>,
    by_title: HashMap<String, Vec<usize>>,
    /// Each album's normalization gain, in dB, by album id.
    album_gains: HashMap<String, f32>,
}

impl Index {
    pub fn new(tracks: Vec<Track>, album_gains: HashMap<String, f32>) -> Self {
        let mut index = Index {
            tracks,
            album_gains,
            ..Default::default()
        };
        for (i, track) in index.tracks.iter().enumerate() {
            index.by_id.insert(track.id.clone(), i);
            index
                .by_title
                .entry(track.title_key.clone())
                .or_default()
                .push(i);
        }
        index
    }

    pub fn get(&self, id: &str) -> Option<&Track> {
        self.by_id.get(id).map(|&i| &self.tracks[i])
    }

    pub fn album_gain(&self, album_id: &str) -> Option<f32> {
        self.album_gains.get(album_id).copied()
    }

    /// The tracks that answer a free-text search, best first: every word of the query starts a
    /// word of the title, an artist or the album.
    pub fn search(&self, query: &str, limit: usize) -> Vec<&Track> {
        let key = matching::normalize(query);
        let words: Vec<&str> = key.split(' ').filter(|w| !w.is_empty()).collect();
        let mut hits: Vec<(u32, &Track)> = self
            .tracks
            .iter()
            .filter_map(|t| {
                matching::search_score(
                    &words,
                    &key,
                    &t.search_title,
                    &t.search_artists,
                    &t.search_album,
                )
                .map(|score| (score, t))
            })
            .collect();
        hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.title.cmp(&b.1.title)));
        hits.into_iter().take(limit).map(|(_, t)| t).collect()
    }

    /// The library's copy of a song described elsewhere: the same title once cleaned, an artist in
    /// common, lengths within three seconds. Of several, the closest in length.
    pub fn find(&self, artist: &str, title: &str, duration_ms: Option<u64>) -> Option<&Track> {
        let candidates = self.by_title.get(&matching::title_key(title))?;
        candidates
            .iter()
            .map(|&i| &self.tracks[i])
            .filter(|t| t.artists.iter().any(|a| matching::artists_match(a, artist)))
            .filter(|t| matching::lengths_match(t.duration_ms, duration_ms))
            .min_by_key(|t| match (t.duration_ms, duration_ms) {
                (Some(a), Some(b)) => a.abs_diff(b),
                _ => u64::MAX,
            })
    }
}

/// A track's audio as Jellyfin reads its file (`MediaSources[0]`): what the stream will be.
#[derive(Clone, Debug, Default)]
pub struct Detail {
    pub quality: Quality,
    /// Bytes in the file.
    pub size: Option<u64>,
}

fn codec_is_lossless(codec: &str) -> bool {
    let codec = codec.to_ascii_lowercase();
    matches!(
        codec.as_str(),
        "flac" | "alac" | "wav" | "aiff" | "ape" | "wavpack" | "tta" | "truehd" | "mlp"
    ) || codec.starts_with("pcm_")
}

fn as_u32(v: &Value) -> Option<u32> {
    v.as_u64().and_then(|n| u32::try_from(n).ok())
}

/// The audio stream's facts in a Jellyfin item or media source.
fn quality_of(container: Option<&str>, streams: Option<&Value>, bitrate: Option<u32>) -> Quality {
    let audio = streams
        .and_then(Value::as_array)
        .and_then(|s| s.iter().find(|m| m["Type"] == "Audio"));
    let codec = audio
        .and_then(|a| a["Codec"].as_str())
        .or(container)
        .map(str::to_ascii_lowercase);
    Quality {
        lossless: codec.as_deref().is_some_and(codec_is_lossless),
        codec,
        bit_depth: audio.and_then(|a| as_u32(&a["BitDepth"])),
        sample_rate: audio.and_then(|a| as_u32(&a["SampleRate"])),
        channels: audio.and_then(|a| as_u32(&a["Channels"])),
        bitrate: audio.and_then(|a| as_u32(&a["BitRate"])).or(bitrate),
    }
}

/// A track from one item of `/Users/{id}/Items`. Items without an id or a name are skipped.
pub fn track_from_item(item: &Value) -> Option<Track> {
    let id = item["Id"].as_str()?.to_string();
    let title = item["Name"].as_str().filter(|n| !n.is_empty())?.to_string();
    let mut artists: Vec<String> = item["Artists"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    if let Some(album_artist) = item["AlbumArtist"].as_str().filter(|a| !a.is_empty()) {
        if !artists.iter().any(|a| a == album_artist) {
            artists.push(album_artist.to_string());
        }
    }
    let album = item["Album"].as_str().filter(|a| !a.is_empty()).map(String::from);
    let image = if item["ImageTags"]["Primary"].is_string() {
        Some(id.clone())
    } else if item["AlbumPrimaryImageTag"].is_string() {
        item["AlbumId"].as_str().map(String::from)
    } else {
        None
    };
    let quality = quality_of(item["Container"].as_str(), Some(&item["MediaStreams"]), None);
    let album_id = item["AlbumId"].as_str().filter(|a| !a.is_empty()).map(String::from);
    let gain = item["NormalizationGain"].as_f64().map(|g| g as f32).filter(|g| g.is_finite());
    Some(Track::from_record(Record {
        duration_ms: item["RunTimeTicks"].as_u64().map(|ticks| ticks / 10_000),
        id,
        title,
        artists,
        album,
        quality,
        image,
        album_id,
        gain,
    }))
}

/// Writes the index to `path` whole: a new file put in place of the old.
async fn keep(path: &std::path::Path, snapshot: &Snapshot) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let part = path.with_extension("json.part");
    tokio::fs::write(&part, serde_json::to_vec(snapshot).map_err(std::io::Error::other)?).await?;
    tokio::fs::rename(&part, path).await
}

/// Why the library can't answer right now.
#[derive(Debug)]
pub enum LibraryError {
    /// Jellyfin turned the token down: a setup problem, not an outage.
    Refused,
    Unreachable(String),
}

impl std::fmt::Display for LibraryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused => write!(f, "Jellyfin refused JELLYFIN_TOKEN"),
            Self::Unreachable(why) => write!(f, "Jellyfin did not answer: {why}"),
        }
    }
}

impl From<reqwest::Error> for LibraryError {
    fn from(e: reqwest::Error) -> Self {
        if e.status() == Some(reqwest::StatusCode::UNAUTHORIZED) {
            Self::Refused
        } else {
            Self::Unreachable(e.to_string())
        }
    }
}

/// Where the index stands, for search.
pub enum Status {
    Ready(Arc<Index>),
    /// The first read is under way.
    Loading,
    /// A read failed, and there is no index to fall back on.
    Unavailable,
}

pub struct Library {
    http: reqwest::Client,
    base: String,
    token: String,
    user_id: tokio::sync::OnceCell<String>,
    /// The last index read in full, or kept from before a restart; search keeps using it while
    /// Jellyfin is away.
    index: RwLock<Option<Arc<Index>>>,
    /// When the index was last read from Jellyfin (not at all yet when it came from disk).
    read_at: RwLock<Option<Instant>>,
    /// The last read failed.
    failed: AtomicBool,
    /// One rebuild at a time.
    building: tokio::sync::Mutex<()>,
    /// Where the index is kept between restarts.
    snapshot: Option<PathBuf>,
}

impl Library {
    /// The library at `base` as the user `token` belongs to, starting from the index kept at
    /// `snapshot` when there is one.
    pub fn new(http: reqwest::Client, base: &str, token: &str, snapshot: Option<PathBuf>) -> Self {
        let kept = snapshot.as_ref().and_then(|path| {
            let kept: Snapshot = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
            let tracks: Vec<Track> = kept.tracks.into_iter().map(Track::from_record).collect();
            tracing::info!("Music library: {} tracks as last read, reading it again", tracks.len());
            Some(Arc::new(Index::new(tracks, kept.album_gains)))
        });
        Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            user_id: tokio::sync::OnceCell::new(),
            index: RwLock::new(kept),
            read_at: RwLock::new(None),
            failed: AtomicBool::new(false),
            building: tokio::sync::Mutex::new(()),
            snapshot,
        }
    }

    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        // The one form every Jellyfin takes: 12 no longer reads X-Emby-Token unless told to.
        if let Ok(token) = HeaderValue::from_str(&format!("MediaBrowser Token=\"{}\"", self.token)) {
            headers.insert(AUTHORIZATION, token);
        }
        headers
    }

    async fn get_json(&self, path: &str) -> Result<Value, LibraryError> {
        Ok(self
            .http
            .get(format!("{}{path}", self.base))
            .headers(self.headers())
            .timeout(TIMEOUT)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    /// The Jellyfin user the token belongs to.
    async fn user(&self) -> Result<&str, LibraryError> {
        self.user_id
            .get_or_try_init(|| async {
                let me = self.get_json("/Users/Me").await?;
                me["Id"]
                    .as_str()
                    .map(String::from)
                    .ok_or_else(|| LibraryError::Unreachable("Users/Me has no Id".into()))
            })
            .await
            .map(String::as_str)
    }

    /// The index as last read, if it ever was.
    pub fn index(&self) -> Option<Arc<Index>> {
        self.index.read().unwrap().clone()
    }

    /// Where the index stands: there, still being read for the first time, or unreadable.
    pub fn status(&self) -> Status {
        match self.index() {
            Some(index) => Status::Ready(index),
            None if self.failed.load(Ordering::Relaxed) => Status::Unavailable,
            None => Status::Loading,
        }
    }

    /// Reads every track again, unless another read is under way or the index is younger than
    /// `fresh_for`. A failure keeps the last index.
    pub async fn refresh(&self, fresh_for: Duration) -> Result<(), LibraryError> {
        let _turn = self.building.lock().await;
        if self.read_at.read().unwrap().is_some_and(|at| at.elapsed() < fresh_for) {
            return Ok(());
        }
        let started = Instant::now();
        let read = async {
            let user = self.user().await?.to_string();
            tokio::try_join!(self.tracks(&user), self.album_gains(&user))
        };
        let (tracks, album_gains) = match read.await {
            Ok(read) => read,
            Err(e) => {
                self.failed.store(true, Ordering::Relaxed);
                return Err(e);
            }
        };
        let count = tracks.len();
        let snapshot = Snapshot { tracks: tracks.iter().map(Track::record).collect(), album_gains: album_gains.clone() };
        *self.index.write().unwrap() = Some(Arc::new(Index::new(tracks, album_gains)));
        *self.read_at.write().unwrap() = Some(Instant::now());
        self.failed.store(false, Ordering::Relaxed);
        tracing::info!("Music library: {count} tracks, read in {:.1} s", started.elapsed().as_secs_f64());
        if let Some(path) = &self.snapshot {
            if let Err(e) = keep(path, &snapshot).await {
                tracing::warn!("Keeping the music library's index: {e}");
            }
        }
        Ok(())
    }

    /// Every track, its pages read PAGES_AT_ONCE at a time (in order, each track once).
    async fn tracks(&self, user: &str) -> Result<Vec<Track>, LibraryError> {
        let page = |start: usize| {
            let path = format!(
                "/Users/{user}/Items?IncludeItemTypes=Audio&Recursive=true&Fields=MediaStreams\
                 &EnableImageTypes=Primary&ImageTypeLimit=1&EnableUserData=false\
                 &SortBy=SortName&SortOrder=Ascending&StartIndex={start}&Limit={PAGE}"
            );
            async move { self.get_json(&path).await }
        };
        let first = page(0).await?;
        let total = first["TotalRecordCount"].as_u64().unwrap_or(0) as usize;
        let rest: Vec<Value> = futures::stream::iter((PAGE..total).step_by(PAGE))
            .map(page)
            .buffered(PAGES_AT_ONCE)
            .try_collect()
            .await?;
        let mut seen = HashSet::new();
        Ok(std::iter::once(&first)
            .chain(&rest)
            .flat_map(|page| page["Items"].as_array().into_iter().flatten())
            .filter_map(track_from_item)
            .filter(|track| seen.insert(track.id.clone()))
            .collect())
    }

    /// Albums' gains, for tracks played in album order.
    async fn album_gains(&self, user: &str) -> Result<HashMap<String, f32>, LibraryError> {
        let mut album_gains = HashMap::new();
        let mut start = 0;
        loop {
            let page = self
                .get_json(&format!(
                    "/Users/{user}/Items?IncludeItemTypes=MusicAlbum&Recursive=true&EnableImageTypes=Primary\
                     &ImageTypeLimit=0&EnableUserData=false&StartIndex={start}&Limit={PAGE}"
                ))
                .await?;
            let items = page["Items"].as_array().cloned().unwrap_or_default();
            album_gains.extend(items.iter().filter_map(|album| {
                let gain = album["NormalizationGain"].as_f64().filter(|g| g.is_finite())?;
                Some((album["Id"].as_str()?.to_string(), gain as f32))
            }));
            let total = page["TotalRecordCount"].as_u64().unwrap_or(0) as usize;
            start += PAGE;
            if items.is_empty() || start >= total {
                return Ok(album_gains);
            }
        }
    }

    /// The file behind a track: its codec, depth, rate, bitrate and size.
    pub async fn detail(&self, item_id: &str) -> Result<Detail, LibraryError> {
        let user = self.user().await?.to_string();
        let item = self
            .get_json(&format!("/Users/{user}/Items/{item_id}?Fields=MediaSources"))
            .await?;
        let source = &item["MediaSources"][0];
        let size = source["Size"].as_u64();
        let duration_ms = item["RunTimeTicks"].as_u64().map(|t| t / 10_000);
        let bitrate = as_u32(&source["Bitrate"]).or_else(|| {
            let (size, ms) = (size?, duration_ms.filter(|&ms| ms > 0)?);
            u32::try_from(size * 8 * 1000 / ms).ok()
        });
        let mut quality = quality_of(
            source["Container"].as_str().or(item["Container"].as_str()),
            Some(&source["MediaStreams"]),
            bitrate,
        );
        // The file's overall rate is what the stream costs; the audio stream's own figure can be
        // missing (FLAC) or nominal.
        quality.bitrate = bitrate.or(quality.bitrate);
        Ok(Detail { quality, size })
    }

    /// The original file, bit for bit, with the listener's Range passed on.
    pub async fn original(
        &self,
        item_id: &str,
        range: Option<&HeaderValue>,
    ) -> reqwest::Result<reqwest::Response> {
        let mut request = self
            .http
            .get(format!("{}/Audio/{item_id}/stream?static=true", self.base))
            .headers(self.headers());
        if let Some(range) = range {
            request = request.header(RANGE, range);
        }
        request.send().await?.error_for_status()
    }

    /// An item's primary image, at most `width` pixels wide.
    pub async fn image(&self, item_id: &str, width: u32) -> reqwest::Result<reqwest::Response> {
        self.http
            .get(format!(
                "{}/Items/{item_id}/Images/Primary?maxWidth={width}&quality=85",
                self.base
            ))
            .headers(self.headers())
            .timeout(TIMEOUT)
            .send()
            .await?
            .error_for_status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(id: &str, name: &str, artist: &str, album: &str, seconds: u64) -> Value {
        json!({
            "Id": id, "Name": name, "Artists": [artist], "AlbumArtist": artist, "Album": album,
            "AlbumId": format!("album-{id}"), "AlbumPrimaryImageTag": "t", "RunTimeTicks": seconds * 10_000_000,
            "Container": "flac",
            "MediaStreams": [{ "Type": "Audio", "Codec": "flac", "BitDepth": 24, "SampleRate": 96000 }],
        })
    }

    fn index() -> Index {
        Index::new(
            [
                item("t1", "Harder, Better, Faster, Stronger", "Daft Punk", "Discovery", 224),
                item("t2", "One More Time", "Daft Punk", "Discovery", 320),
                item("t3", "Everlong", "Foo Fighters", "The Colour and the Shape", 250),
                item("t4", "Discovery Channel", "Someone Else", "Shows", 200),
            ]
            .iter()
            .filter_map(track_from_item)
            .collect(),
            HashMap::from([("album-t1".to_string(), -7.5)]),
        )
    }

    #[test]
    fn tracks_and_albums_carry_their_normalization_gain() {
        let mut with_gain = item("t9", "Loud", "Artist", "Album", 100);
        with_gain["NormalizationGain"] = json!(-10.9);
        let track = track_from_item(&with_gain).unwrap();
        assert_eq!((track.gain, track.album_id.as_deref()), (Some(-10.9), Some("album-t9")));
        assert_eq!(index().album_gain("album-t1"), Some(-7.5));
        assert_eq!(index().album_gain("album-t2"), None);
    }

    #[test]
    fn only_cd_quality_stereo_flac_goes_out_as_it_is() {
        let q = |codec: &str, bits, rate, channels| Quality {
            codec: Some(codec.into()),
            lossless: true,
            bit_depth: Some(bits),
            sample_rate: Some(rate),
            channels: Some(channels),
            bitrate: None,
        };
        assert!(q("flac", 16, 44_100, 2).is_cd_flac());
        assert!(q("flac", 16, 48_000, 2).is_cd_flac());
        assert!(!q("flac", 24, 44_100, 2).is_cd_flac(), "24-bit is dithered down");
        assert!(!q("flac", 16, 96_000, 2).is_cd_flac());
        assert!(!q("flac", 24, 48_000, 6).is_cd_flac(), "multichannel is folded to stereo");
        assert!(!q("alac", 16, 44_100, 2).is_cd_flac(), "Chromium plays no ALAC");
    }

    #[test]
    fn items_become_tracks_with_their_quality_and_cover() {
        let t = track_from_item(&item("t1", "Song", "Artist", "Album", 100)).unwrap();
        assert_eq!(t.duration_ms, Some(100_000));
        assert_eq!(t.image.as_deref(), Some("album-t1"), "the album's cover when the track has none");
        assert_eq!(
            t.quality,
            Quality { codec: Some("flac".into()), lossless: true, bit_depth: Some(24), sample_rate: Some(96000), channels: None, bitrate: None }
        );
        let mp3 = track_from_item(&json!({ "Id": "x", "Name": "N", "Container": "mp3", "ImageTags": { "Primary": "p" } })).unwrap();
        assert!(!mp3.quality.lossless);
        assert_eq!(mp3.image.as_deref(), Some("x"));
        assert!(track_from_item(&json!({ "Id": "x", "Name": "" })).is_none());
    }

    #[test]
    fn search_finds_words_across_artist_and_title() {
        let index = index();
        let ids = |q: &str| index.search(q, 10).iter().map(|t| t.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids("daft punk harder"), ["t1"]);
        assert_eq!(ids("everlong"), ["t3"]);
        assert_eq!(ids("discovery")[0], "t4", "a title hit ranks above album hits");
        assert_eq!(ids("discovery").len(), 3);
        assert!(ids("nothing like this").is_empty());
        assert!(ids("").is_empty());
    }

    #[test]
    fn find_matches_title_artist_and_length() {
        let index = index();
        let found = |artist: &str, title: &str, ms: Option<u64>| index.find(artist, title, ms).map(|t| t.id.clone());
        assert_eq!(found("Daft Punk", "Harder, Better, Faster, Stronger (Official Video)", Some(225_500)).as_deref(), Some("t1"));
        let channel = matching::clean_channel("DaftPunkVEVO");
        assert_eq!(found(&channel, "Harder Better Faster Stronger", Some(224_000)).as_deref(), Some("t1"), "a channel's run-together name");
        assert_eq!(found("Justice", "Harder Better Faster Stronger", Some(224_000)), None, "another artist's cover");
        assert_eq!(found("Daft Punk", "Harder Better Faster Stronger", Some(330_000)), None, "another cut");
        assert_eq!(found("Muse", "Everlong", Some(250_000)), None, "another artist");
        assert_eq!(found("Foo Fighters", "Everlong", None).as_deref(), Some("t3"), "length unknown");
    }
}
