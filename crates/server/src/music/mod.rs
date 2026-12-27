//! Room music: every voice room plays the owner's library first (Jellyfin) and YouTube for the
//! rest, everyone in the room hearing the same track at the same moment: Opus 256 kbps by default,
//! CD-quality FLAC for listeners who choose lossless while the upload allows it. The server owns
//! each room's queue and timeline (`room`), reads the library (`library`) and YouTube
//! (`youtube`), makes the copies it streams (`copies`, with `ffmpeg`), measures how loud each
//! track is for volume matching (`loudness`), watches for screen shares (`share`), and streams the
//! audio to listeners (`stream`). With several Flux servers, a room's music may come from another
//! one: its library, its YouTube, its upload (`remote`, and `guests` on that server).
//! docs/ARCHITECTURE.md, "Room music".

pub mod copies;
pub mod ffmpeg;
pub mod guests;
pub mod library;
pub mod loudness;
pub mod matching;
pub mod remote;
pub mod requests;
pub mod room;
pub mod share;
pub mod stream;
pub mod youtube;

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::config::Config;
use copies::{Copies, Kind};
use ffmpeg::Ffmpeg;
use guests::Guests;
use library::Library;
use loudness::{Input, Level, Loudness};
use remote::{EntryNews, Remote, Synced};
use requests::Requests;
use share::Share;
use room::{Current, Entry, Readiness, RoomState, Rooms, Source};
use stream::{Budget, Signer};
use youtube::{FetchState, YouTube};

pub struct Music {
    /// This server's id (`SERVER_ID`), which its entries carry, and its name.
    pub own: String,
    pub own_name: String,
    /// The other servers rooms can have their music from.
    pub remotes: Vec<Arc<Remote>>,
    /// Main's rooms this server plays in, when another one is main.
    pub guests: Guests,
    /// None when Flux has no Jellyfin set up (`JELLYFIN_URL`, `JELLYFIN_TOKEN`).
    pub library: Option<Arc<Library>>,
    pub youtube: Arc<YouTube>,
    pub ffmpeg: Arc<Ffmpeg>,
    /// The Opus and CD-quality copies of library tracks.
    pub copies: Arc<Copies>,
    /// How loud each track is, for volume matching.
    pub loudness: Arc<Loudness>,
    /// Whether a screen share is live, which puts lossless listeners on Opus meanwhile.
    pub share: Share,
    /// Rooms with a lossless listener, whose coming tracks get their CD-quality copy ahead.
    lossless_rooms: std::sync::Mutex<HashSet<String>>,
    pub rooms: Rooms,
    pub signer: Signer,
    pub budget: Budget,
    /// None unless `ATHION_BOOKS_URL` is set too.
    pub requests: Option<Requests>,
    pub public_url: String,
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
    /// Who started it; absent when it came up in turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_by: Option<room::By>,
    /// Its last pause or resume, and whose; absent until there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toggled: Option<room::Toggle>,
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
    /// The server its searches go to and its new tracks come from, by id, when there are several
    /// (crate::music::remote). `requests` and `library` are about that one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// Whether admins can ask for a missing album (athion-books is set up).
    pub requests: bool,
    /// Whether the library is set up at all.
    pub library: bool,
    /// A screen share is live: lossless listeners get Opus meanwhile.
    pub share: bool,
    /// Entries' gains are volume matching's (crate::music::loudness): to -14 LUFS, turned up only
    /// under a true peak of -1 dBTP and by +12 dB at most, never so a track clips. Older servers
    /// sent gains to -18 LUFS with no peak known, which players only ever turned down.
    pub peak_safe_gains: bool,
}

/// Where a library entry's audio comes from: its original file, or a copy the server made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Feed {
    Original,
    Copy(Kind),
}

/// An entry's feed for each quality.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    pub opus: Feed,
    pub lossless: Feed,
}

impl Plan {
    pub fn feed(self, quality: stream::Quality) -> Feed {
        match quality {
            stream::Quality::Opus => self.opus,
            stream::Quality::Lossless => self.lossless,
        }
    }
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Music {
    pub fn new(http: reqwest::Client, db: sqlx::SqlitePool, config: &Config) -> Self {
        let cache = Path::new(&config.upload_dir).join("music-cache");
        let library = match (&config.jellyfin_url, &config.jellyfin_token) {
            (Some(url), Some(token)) => Some(Arc::new(Library::new(http.clone(), url, token, Some(cache.join("library.json"))))),
            _ => None,
        };
        let requests = match (&config.athion_books_url, &config.jellyfin_token) {
            (Some(books), Some(token)) => Some(Requests::new(http.clone(), books, &config.musicbrainz_url, token)),
            _ => None,
        };
        let ffmpeg = Arc::new(Ffmpeg::new(config.ffmpeg.clone().unwrap_or_else(|| "ffmpeg".into()).into()));
        Self {
            own: config.server_id.clone(),
            own_name: config.server_name.clone(),
            remotes: config.peers.iter().map(|peer| Arc::new(Remote::new(peer.clone(), http.clone()))).collect(),
            guests: Guests::default(),
            library,
            youtube: Arc::new(YouTube::new(
                config.yt_dlp.clone().map_or_else(|| youtube::YT_DLP.clone(), Into::into),
                cache.join("youtube"),
            )),
            copies: Arc::new(Copies::new(cache.join("copies"), ffmpeg.clone())),
            loudness: Arc::new(Loudness::new(db.clone(), ffmpeg.clone())),
            ffmpeg,
            share: Share::new(http.clone(), config),
            lossless_rooms: std::sync::Mutex::default(),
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

    /// The other server of that id, if there is one.
    pub fn remote(&self, id: &str) -> Option<&Arc<Remote>> {
        self.remotes.iter().find(|remote| remote.peer.id == id)
    }

    /// Whether this server plays `entry` itself.
    pub fn is_ours(&self, entry: &Entry) -> bool {
        entry.server.is_empty() || entry.server == self.own
    }

    /// The gains one of this server's entries plays at, alone and in its album's order.
    fn gains(&self, entry: &Entry) -> (Option<f32>, Option<f32>) {
        match self.loudness.known(entry.source, &entry.source_id) {
            Some(measured) => (
                Some(loudness::gain(measured)),
                entry.album_gain.map(|album| loudness::album_gain(album, measured)),
            ),
            None => (entry.gain.map(loudness::from_jellyfin), entry.album_gain.map(loudness::from_jellyfin)),
        }
    }

    /// An entry as clients get it: its cover, and in place of the library's own gains the ones it
    /// plays at (crate::music::loudness), the same for every listener.
    pub fn entry_view(&self, entry: &Entry) -> EntryView {
        let mut entry = entry.clone();
        let remote = if self.is_ours(&entry) { None } else { self.remote(&entry.server) };
        let art = match entry.source {
            Source::Library => entry.image.as_deref().map(|image| match remote {
                Some(remote) => format!("{}/api/music/art/{image}", remote.peer.url),
                None => self.art_url(image),
            }),
            Source::Youtube => Some(format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", entry.source_id)),
        };
        (entry.gain, entry.album_gain) = match remote.and_then(|remote| remote.news(&entry)) {
            Some(news) => (news.gain, news.album_gain),
            None => self.gains(&entry),
        };
        EntryView { entry, art }
    }

    /// A room's music as clients get it; `chosen` is the server admins want it from
    /// (crate::music::remote::chosen).
    pub fn view(&self, state: &RoomState, chosen: &str) -> RoomView {
        let (library, requests, _) = self.facts(chosen);
        // A share takes from the upload of the server that plays the track.
        let playing = state.current.as_ref().map(|c| &c.entry).filter(|e| !self.is_ours(e));
        let (.., share) = self.facts(playing.map_or(&self.own, |e| &e.server));
        RoomView {
            current: state.current.as_ref().map(|c: &Current| CurrentView {
                entry: self.entry_view(&c.entry),
                started_at: c.started_at,
                paused_at: c.paused_at,
                loading: c.loading,
                started_by: c.started_by.clone(),
                toggled: c.toggled.clone(),
            }),
            queue: state.queue.iter().map(|e| self.entry_view(e)).collect(),
            notice: state.notice.clone(),
            server_time: now_ms(),
            server: (!self.remotes.is_empty()).then(|| chosen.to_string()),
            requests,
            library,
            share,
            peak_safe_gains: true,
        }
    }

    /// Whether a server has a library, takes requests for missing albums, and carries a screen
    /// share now.
    fn facts(&self, server: &str) -> (bool, bool, bool) {
        match self.remote(server) {
            Some(remote) => remote.facts(),
            None => (self.library.is_some(), self.requests.is_some(), self.share.live()),
        }
    }

    /// What main is told of its rooms this server plays in: asking also gets their tracks ready.
    pub fn news_of_guests(&self) -> Synced {
        let mut down = self.guests.take_down();
        let mut entries = std::collections::HashMap::new();
        for room in self.guests.all() {
            self.prefetch(&room.channel_id, room.soon());
            for entry in room.soon().filter(|e| self.is_ours(e)) {
                let (gain, album_gain) = self.gains(entry);
                let news = EntryNews { state: self.readiness(entry).into(), gain, album_gain, down: down.remove(&entry.id) };
                entries.insert(entry.id.clone(), news);
            }
        }
        let (library, requests, share) = self.facts(&self.own);
        Synced { entries, library, requests, share }
    }

    /// Where a library entry's audio comes from, for each quality: Opus is a copy of a lossless
    /// original; lossless is the original's frames as they are when it is CD-quality FLAC, else a
    /// CD-quality copy, both from the server's disk. A lossy original (MP3, AAC) goes out as it is
    /// either way, and so does everything when there is no ffmpeg to make copies with.
    pub fn plan(&self, entry: &Entry) -> Plan {
        let quality = entry.quality.clone().unwrap_or_default();
        if entry.source != Source::Library || !quality.lossless || !self.ffmpeg.available() {
            return Plan { opus: Feed::Original, lossless: Feed::Original };
        }
        Plan {
            opus: Feed::Copy(Kind::Opus),
            lossless: Feed::Copy(if quality.is_cd_flac() { Kind::Flac } else { Kind::cd_for(quality.sample_rate) }),
        }
    }

    /// Where the `kind` copy of a library entry stands, starting it if need be.
    pub fn copy(&self, entry: &Entry, kind: Kind) -> Option<tokio::sync::watch::Receiver<FetchState>> {
        Some(self.copies.get(self.library.as_ref()?, &entry.source_id, kind))
    }

    /// Whether an entry can be played: its audio is there (`audio_readiness`) and its loudness is
    /// known (or can't be), so it plays at its gain from its first moment. Asking starts what it
    /// waits for: a library track is measured alongside its Opus copy, a YouTube video once the
    /// server has it.
    /// Another server's entry is as that server last said.
    pub fn readiness(&self, entry: &Entry) -> Readiness {
        if !self.is_ours(entry) {
            return match self.remote(&entry.server) {
                Some(remote) => remote.readiness(entry),
                None => Readiness::Failed("its music server is gone".into()),
            };
        }
        let audio = self.audio_readiness(entry);
        let level = match entry.source {
            Source::Library => self.loudness.level(Source::Library, &entry.source_id, || self.library.clone().map(Input::Library)),
            Source::Youtube if audio == Readiness::Ready => {
                let path = match &*self.youtube.fetch(&entry.source_id).borrow() {
                    FetchState::Ready { path, .. } => Some(path.clone()),
                    _ => None,
                };
                self.loudness.level(Source::Youtube, &entry.source_id, || path.map(Input::File))
            }
            Source::Youtube => return audio,
        };
        match (audio, level) {
            (Readiness::Ready, Level::Measuring) => Readiness::Waiting,
            (audio, _) => audio,
        }
    }

    /// Whether an entry's audio is there to play: a library track once its Opus copy is made (or
    /// failed to be: then everyone gets the lossless feed); a YouTube video once the server has
    /// fetched it. Asking starts either.
    fn audio_readiness(&self, entry: &Entry) -> Readiness {
        match entry.source {
            Source::Library => match self.plan(entry).opus {
                Feed::Copy(kind) => match self.copy(entry, kind).map(|rx| rx.borrow().clone()) {
                    Some(FetchState::Fetching) => Readiness::Waiting,
                    _ => Readiness::Ready,
                },
                Feed::Original => Readiness::Ready,
            },
            Source::Youtube => match &*self.youtube.fetch(&entry.source_id).borrow() {
                FetchState::Ready { .. } => Readiness::Ready,
                FetchState::Fetching => Readiness::Waiting,
                FetchState::Failed(_) => Readiness::Failed("YouTube wouldn't give it".into()),
            },
        }
    }

    /// Gets the entries about to play ready (the current one and the next two): YouTube's fetched,
    /// the library's Opus copies made, every one measured and, in a room with a lossless
    /// listener, the CD-quality copies of its current and next tracks. Another server's are its own
    /// to get ready.
    fn prefetch<'a>(&self, channel_id: &str, soon: impl Iterator<Item = &'a Entry>) {
        let soon: Vec<&Entry> = soon.take(3).filter(|e| self.is_ours(e)).collect();
        for entry in &soon {
            drop(self.readiness(entry));
        }
        if !self.lossless_rooms.lock().unwrap().contains(channel_id) {
            return;
        }
        for entry in soon.iter().take(2) {
            if let Feed::Copy(kind) = self.plan(entry).lossless {
                drop(self.copy(entry, kind));
            }
        }
    }

    /// A listener of `channel_id` chose lossless: the room's coming tracks get their copies ahead.
    pub fn on_lossless(&self, channel_id: &str) {
        self.lossless_rooms.lock().unwrap().insert(channel_id.to_string());
    }
}

/// Sends a room's music to the people in it, and has the servers it plays from told.
pub async fn broadcast(app: &crate::AppState, channel_id: &str, state: &RoomState) {
    for remote in &app.music.remotes {
        remote.wake();
    }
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
        state: Box::new(room_view(app, channel_id, state).await),
    };
    app.gateway.send_to_users(&participants, &event, None).await;
}

/// A room's music as clients get it.
pub async fn room_view(app: &crate::AppState, channel_id: &str, state: &RoomState) -> RoomView {
    let chosen = remote::chosen(app, channel_id).await.unwrap_or_else(|e| {
        tracing::error!("Reading the music server of {channel_id}: {e}");
        app.music.own.clone()
    });
    app.music.view(state, &chosen)
}

/// The music's background work: rooms' clocks (hand-overs, YouTube tracks that became ready),
/// the library index, the YouTube cache sweep and yt-dlp updates.
pub fn start(app: Arc<crate::AppState>) {
    // Rooms' clocks, four times a second.
    let ticking = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_millis(250));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut measured = 0;
        loop {
            every.tick().await;
            let music = &ticking.music;
            let now = now_ms();
            let changed = music
                .rooms
                .tick_all(|channel_id, state| {
                    music.prefetch(channel_id, state.soon());
                    state.tick(now, |e| music.readiness(e))
                })
                .await;
            let mut live = HashSet::new();
            for (channel_id, state) in &changed {
                music.prefetch(channel_id, state.soon());
                broadcast(&ticking, channel_id, state).await;
            }
            let playing = music.rooms.playing().await;
            // A measurement ended: rooms playing get the gains of what they play next (a track that
            // waits for its own goes out as it starts).
            let ended = music.loudness.ended();
            let remeasured = ended != measured;
            measured = ended;
            for channel_id in &playing {
                let state = music.rooms.get(channel_id).await;
                if remeasured && !changed.iter().any(|(changed, _)| changed == channel_id) {
                    broadcast(&ticking, channel_id, &state).await;
                }
                live.extend(state.current.iter().map(|c| c.entry.id.clone()));
                live.extend(state.next().map(|e| e.id.clone()));
            }
            let guests = music.guests.all();
            live.extend(guests.iter().flat_map(|room| room.soon()).map(|e| e.id.clone()));
            music.budget.keep_only(&live);
            music
                .lossless_rooms
                .lock()
                .unwrap()
                .retain(|channel| playing.contains(channel) || guests.iter().any(|room| room.channel_id == *channel));
        }
    });

    // ffmpeg: whether it is there, and with which resampler.
    let checking = app.clone();
    tokio::spawn(async move { checking.music.ffmpeg.check().await });

    // Screen shares: asked about while music plays; a change goes to every room playing.
    let watching = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(share::EVERY);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            every.tick().await;
            let playing = watching.music.rooms.playing().await;
            let guests = !watching.music.guests.all().is_empty();
            if (playing.is_empty() && !guests) || !watching.music.share.refresh().await {
                continue;
            }
            tracing::info!("Screen share {}: lossless listeners on {}", if watching.music.share.live() { "live" } else { "over" }, if watching.music.share.live() { "Opus" } else { "lossless again" });
            for channel_id in playing {
                let state = watching.music.rooms.get(&channel_id).await;
                broadcast(&watching, &channel_id, &state).await;
            }
        }
    });

    // The other servers' music, while this one is main.
    if app.peers.main().is_none() {
        for remote in &app.music.remotes {
            tokio::spawn(remote.clone().follow(app.clone()));
        }
    }

    // The library index: at once, then every ten minutes; every 30 s while there is none at all.
    if let Some(library) = app.music.library.clone() {
        tokio::spawn(async move {
            loop {
                if let Err(e) = library.refresh(Duration::from_secs(60)).await {
                    tracing::warn!("Reading the music library: {e}");
                }
                let wait = if library.index().is_some() { library::REFRESH } else { library::RETRY };
                tokio::time::sleep(wait).await;
            }
        });
    }

    // The YouTube cache: swept hourly. yt-dlp: updated daily.
    let sweeping = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(3600));
        loop {
            every.tick().await;
            let (youtube, made) = (sweeping.music.youtube.clone(), sweeping.music.copies.clone());
            let removed = tokio::task::spawn_blocking(move || {
                youtube.sweep() + youtube::sweep_dir(&made.dir, copies::CACHE_BYTES, youtube::CACHE_AGE, &made.in_flight())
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
    if let Err(e) = app.music.rooms.update(channel_id, |state| state.pause(now, None)).await {
        tracing::error!("Pausing the music of {channel_id}: {e}");
    }
}
