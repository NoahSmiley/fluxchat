//! Room music: every voice room plays the owner's library first (Jellyfin, lossless) and YouTube
//! for the rest, everyone in the room hearing the same track at the same moment. The server owns
//! each room's queue and timeline (`room`), reads the library (`library`) and YouTube
//! (`youtube`), and streams the audio to listeners (`stream`). docs/ARCHITECTURE.md, "Room music".

pub mod library;
pub mod matching;
pub mod opus;
pub mod requests;
pub mod room;
pub mod stream;
pub mod youtube;

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::config::Config;
use library::Library;
use opus::OpusCache;
use requests::Requests;
use room::{Current, Entry, Readiness, RoomState, Rooms, Source};
use stream::{Budget, Signer};
use youtube::{FetchState, YouTube};

pub struct Music {
    /// None when Flux has no Jellyfin set up (`JELLYFIN_URL`, `JELLYFIN_TOKEN`).
    pub library: Option<Arc<Library>>,
    pub youtube: Arc<YouTube>,
    /// Opus copies of library tracks, for listeners who can't take the original.
    pub opus: Arc<OpusCache>,
    /// Rooms with a listener on Opus, whose coming tracks get their Opus copy ready ahead.
    opus_rooms: std::sync::Mutex<HashSet<String>>,
    pub rooms: Rooms,
    pub signer: Signer,
    pub budget: Budget,
    /// None unless `ATHION_BOOKS_URL` is set too.
    pub requests: Option<Requests>,
    public_url: String,
}

/// An entry as clients see it: what plays, and where its cover is.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryView {
    #[serde(flatten)]
    pub entry: Entry,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub art: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentView {
    pub entry: EntryView,
    pub started_at: Option<i64>,
    pub paused_at: Option<i64>,
    pub loading: bool,
}

/// A room's music as clients see it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomView {
    pub current: Option<CurrentView>,
    pub queue: Vec<EntryView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<room::Notice>,
    /// Server time when this was sent, for clients measuring their clock against it.
    pub server_time: i64,
    /// Whether admins can ask for a missing album (athion-books is set up).
    pub requests: bool,
    /// Whether the library is set up at all.
    pub library: bool,
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Music {
    pub fn new(http: reqwest::Client, db: sqlx::SqlitePool, config: &Config) -> Self {
        let library = match (&config.jellyfin_url, &config.jellyfin_token) {
            (Some(url), Some(token)) => Some(Arc::new(Library::new(http.clone(), url, token))),
            _ => None,
        };
        let requests = match (&config.athion_books_url, &config.jellyfin_token) {
            (Some(books), Some(token)) => Some(Requests::new(http, books, &config.musicbrainz_url, token)),
            _ => None,
        };
        Self {
            library,
            youtube: Arc::new(YouTube::new(
                config.yt_dlp.clone().map_or_else(|| youtube::YT_DLP.clone(), Into::into),
                Path::new(&config.upload_dir).join("music-cache").join("youtube"),
            )),
            opus: Arc::new(OpusCache::new(Path::new(&config.upload_dir).join("music-cache").join("opus"))),
            opus_rooms: std::sync::Mutex::default(),
            rooms: Rooms::new(db),
            signer: Signer::new(&config.auth_secret),
            budget: Budget::new(config.music_upload_kbps),
            requests,
            public_url: config.public_url.clone(),
        }
    }

    /// Where clients fetch a library item's cover.
    pub fn art_url(&self, image: &str) -> String {
        format!("{}/api/music/art/{image}", self.public_url)
    }

    pub fn stream_url(&self, token: &str) -> String {
        format!("{}/api/music/stream/{token}", self.public_url)
    }

    pub fn entry_view(&self, entry: &Entry) -> EntryView {
        let art = match entry.source {
            Source::Library => entry.image.as_deref().map(|image| self.art_url(image)),
            Source::Youtube => Some(format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", entry.source_id)),
        };
        EntryView { entry: entry.clone(), art }
    }

    pub fn view(&self, state: &RoomState) -> RoomView {
        RoomView {
            current: state.current.as_ref().map(|c: &Current| CurrentView {
                entry: self.entry_view(&c.entry),
                started_at: c.started_at,
                paused_at: c.paused_at,
                loading: c.loading,
            }),
            queue: state.queue.iter().map(|e| self.entry_view(e)).collect(),
            notice: state.notice.clone(),
            server_time: now_ms(),
            requests: self.requests.is_some(),
            library: self.library.is_some(),
        }
    }

    /// Whether an entry's audio is there to play: library tracks always are; a YouTube video once
    /// the server has fetched it (asking starts the fetch).
    pub fn readiness(&self, entry: &Entry) -> Readiness {
        match entry.source {
            Source::Library => Readiness::Ready,
            Source::Youtube => match &*self.youtube.fetch(&entry.source_id).borrow() {
                FetchState::Ready { .. } => Readiness::Ready,
                FetchState::Fetching => Readiness::Waiting,
                FetchState::Failed(_) => Readiness::Failed("YouTube wouldn't give it".into()),
            },
        }
    }

    /// Starts fetching the YouTube entries about to play (the current one and the next two) and,
    /// in a room with a listener on Opus, the Opus copies of its current and next library tracks.
    fn prefetch(&self, channel_id: &str, state: &RoomState) {
        let soon = state.current.iter().map(|c| &c.entry).chain(state.queue.iter().take(2));
        for entry in soon.filter(|e| e.source == Source::Youtube) {
            drop(self.youtube.fetch(&entry.source_id));
        }
        let Some(library) = &self.library else { return };
        if !self.opus_rooms.lock().unwrap().contains(channel_id) {
            return;
        }
        let next = state.current.iter().map(|c| &c.entry).chain(state.queue.first());
        for entry in next.filter(|e| e.source == Source::Library) {
            drop(self.opus.get(library, &entry.source_id));
        }
    }

    /// A listener of `channel_id` is on Opus: the room's coming tracks get their copies ahead.
    pub fn on_opus(&self, channel_id: &str) {
        self.opus_rooms.lock().unwrap().insert(channel_id.to_string());
    }
}

/// Sends a room's music to the people in it.
pub async fn broadcast(app: &crate::AppState, channel_id: &str, state: &RoomState) {
    let participants: HashSet<String> = app
        .gateway
        .voice_channel_participants(channel_id)
        .await
        .into_iter()
        .map(|p| p.user_id)
        .collect();
    if participants.is_empty() {
        return;
    }
    let event = crate::ws::events::ServerEvent::MusicState {
        channel_id: channel_id.to_string(),
        state: Box::new(app.music.view(state)),
    };
    app.gateway.send_to_users(&participants, &event, None).await;
}

/// The music's background work: rooms' clocks (hand-overs, YouTube tracks that became ready),
/// the library index, the YouTube cache sweep and yt-dlp updates.
pub fn start(app: Arc<crate::AppState>) {
    // Rooms' clocks, four times a second.
    let ticking = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_millis(250));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            every.tick().await;
            let music = &ticking.music;
            let now = now_ms();
            let changed = music
                .rooms
                .tick_all(|channel_id, state| {
                    music.prefetch(channel_id, state);
                    state.tick(now, |e| music.readiness(e))
                })
                .await;
            let mut live = HashSet::new();
            for (channel_id, state) in &changed {
                music.prefetch(channel_id, state);
                broadcast(&ticking, channel_id, state).await;
            }
            let playing = music.rooms.playing().await;
            for channel_id in &playing {
                let state = music.rooms.get(channel_id).await;
                live.extend(state.current.iter().map(|c| c.entry.id.clone()));
                live.extend(state.next().map(|e| e.id.clone()));
            }
            music.budget.keep_only(&live);
            music.opus_rooms.lock().unwrap().retain(|channel| playing.contains(channel));
        }
    });

    // The library index: at once, then every ten minutes.
    if app.music.library.is_some() {
        let reading = app.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(library::REFRESH);
            loop {
                every.tick().await;
                if let Some(library) = &reading.music.library {
                    if let Err(e) = library.refresh(Duration::from_secs(60)).await {
                        tracing::warn!("Reading the music library: {e}");
                    }
                }
            }
        });
    }

    // The YouTube cache: swept hourly. yt-dlp: updated daily.
    let sweeping = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(3600));
        loop {
            every.tick().await;
            let (youtube, opus) = (sweeping.music.youtube.clone(), sweeping.music.opus.clone());
            let removed = tokio::task::spawn_blocking(move || {
                youtube.sweep() + youtube::sweep_dir(&opus.dir, youtube::CACHE_BYTES, youtube::CACHE_AGE, &opus.in_flight())
            })
            .await
            .unwrap_or(0);
            if removed > 0 {
                tracing::info!("Removed {removed} cached music file(s)");
            }
        }
    });
    let youtube = app.music.youtube.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(86_400));
        loop {
            every.tick().await;
            if let Err(e) = youtube.update().await {
                tracing::warn!("Updating yt-dlp: {e}");
            }
        }
    });

    // After a restart, clients announce their voice joins again within seconds; music playing in
    // a room nobody came back to pauses.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        for channel_id in app.music.rooms.playing().await {
            if app.gateway.voice_channel_participants(&channel_id).await.is_empty() {
                pause_empty(&app, &channel_id).await;
            }
        }
    });
}

/// Pauses a room's music once nobody is left to hear it.
pub async fn pause_empty(app: &crate::AppState, channel_id: &str) {
    let now = now_ms();
    if let Err(e) = app.music.rooms.update(channel_id, |state| state.pause(now)).await {
        tracing::error!("Pausing the music of {channel_id}: {e}");
    }
}
