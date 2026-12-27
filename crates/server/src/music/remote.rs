//! The other servers' music: rooms whose admins chose another server's library and upload
//! (`channels.music_server`, or the community's `servers.music_server`). Main keeps every room's
//! queue and timeline (crate::music::room) wherever its tracks come from; the other server
//! searches, gets each track ready, says at which gain it plays, and streams it to the listeners
//! itself (crate::music::guests, crate::routes::peer_music). Each entry says whose it is
//! (`Entry::server`), so a queue outlives a change of the choice and may hold tracks of several.
//!
//! What main needs to know at any moment (is a track ready, at what gain) it asks of the other
//! server every second for all its rooms at once, four times as often while something isn't
//! ready, and at once when a room changes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use super::guests::GuestRoom;
use super::room::{Entry, Readiness};
use super::{broadcast, now_ms};
use crate::error::AppError;
use crate::peers::{Peer, PeerError};
use crate::AppState;

/// How often a server is asked about its rooms' music, while something of it isn't ready, and
/// while it has none.
const EVERY: Duration = Duration::from_secs(1);
const WHILE_WAITING: Duration = Duration::from_millis(250);
const WHILE_IDLE: Duration = Duration::from_secs(30);
/// How soon one that doesn't answer is tried again.
const RETRY: Duration = Duration::from_secs(3);
/// How long it may take over that, and over a search or a new track (YouTube takes seconds).
const ANSWER_WITHIN: Duration = Duration::from_secs(5);
const SEARCH_WITHIN: Duration = Duration::from_secs(45);
/// Out of reach this long, its music pauses. Not at once: the listeners may well reach it still.
const GONE_AFTER: Duration = Duration::from_secs(20);

/// What main asks: about all the rooms this server plays in.
#[derive(Debug, Serialize, Deserialize)]
pub struct Sync {
    pub rooms: Vec<GuestRoom>,
}

/// And what it is told.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Synced {
    /// By entry id: each of the rooms' current and next two that are this server's.
    pub entries: HashMap<String, EntryNews>,
    /// What `RoomView` says of the server the room's music is from.
    pub library: bool,
    pub requests: bool,
    pub share: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryNews {
    pub state: Standing,
    /// The gain it plays at, and in its album's order (crate::music::loudness).
    #[serde(default)]
    pub gain: Option<f32>,
    #[serde(default)]
    pub album_gain: Option<f32>,
    /// The library failed someone listening to it since last asked.
    #[serde(default)]
    pub down: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    Ready,
    Waiting,
    Failed(String),
}

impl From<Readiness> for Standing {
    fn from(readiness: Readiness) -> Self {
        match readiness {
            Readiness::Ready => Self::Ready,
            Readiness::Waiting => Self::Waiting,
            Readiness::Failed(why) => Self::Failed(why),
        }
    }
}

#[derive(Default)]
struct Heard {
    last: Synced,
    /// Since when it hasn't answered; None while it does.
    failing: Option<Instant>,
    /// It answered at least once.
    ever: bool,
}

/// Another server's music, as main knows it.
pub struct Remote {
    pub peer: Peer,
    http: reqwest::Client,
    heard: Mutex<Heard>,
    changed: Notify,
}

impl Remote {
    pub fn new(peer: Peer, http: reqwest::Client) -> Self {
        Self { peer, http, heard: Mutex::default(), changed: Notify::new() }
    }

    /// It answered the last time it was asked.
    pub fn up(&self) -> bool {
        let heard = self.heard.lock().unwrap();
        heard.ever && heard.failing.is_none()
    }

    /// What it last said of itself: whether it has a library, takes requests, and carries a screen
    /// share.
    pub fn facts(&self) -> (bool, bool, bool) {
        let heard = self.heard.lock().unwrap();
        (heard.last.library, heard.last.requests, heard.last.share)
    }

    pub fn readiness(&self, entry: &Entry) -> Readiness {
        match self.news(entry).map(|news| news.state) {
            Some(Standing::Ready) => Readiness::Ready,
            Some(Standing::Failed(why)) => Readiness::Failed(why),
            Some(Standing::Waiting) | None => Readiness::Waiting,
        }
    }

    pub fn news(&self, entry: &Entry) -> Option<EntryNews> {
        self.heard.lock().unwrap().last.entries.get(&entry.id).cloned()
    }

    /// Has it asked again now: a room changed.
    pub fn wake(&self) {
        self.changed.notify_one();
    }

    /// One question of its own (`/api/peer/music/<what>`), its refusal in its words.
    pub async fn ask<T: DeserializeOwned>(&self, what: &str, body: &impl Serialize) -> Result<T, AppError> {
        // Nobody waits on one known to be away.
        if self.heard.lock().unwrap().failing.is_some() {
            return Err(AppError::new(StatusCode::BAD_GATEWAY, self.not_answering()));
        }
        let answer = self.peer.call(&self.http, &format!("music/{what}"), body, SEARCH_WITHIN).await;
        answer.map_err(|e| match e {
            PeerError::Refused(status, why) => AppError::new(status, why),
            PeerError::Unreachable(why) => {
                tracing::warn!("Asking {} for music/{what}: {why}", self.peer.id);
                self.wake();
                AppError::new(StatusCode::BAD_GATEWAY, self.not_answering())
            }
        })
    }

    pub fn not_answering(&self) -> String {
        format!("The music server {} isn't answering", self.peer.name)
    }

    /// Main's side of the talk, for as long as it runs.
    pub async fn follow(self: Arc<Self>, app: Arc<AppState>) {
        loop {
            let rooms = rooms_of(&app, &self.peer.id).await;
            let idle = rooms.is_empty();
            let question = Sync { rooms: rooms.clone() };
            let asked = self.peer.call::<Synced>(&self.http, "music/sync", &question, ANSWER_WITHIN);
            let wait = match asked.await {
                Ok(told) => {
                    let waiting = told.entries.values().any(|news| news.state == Standing::Waiting);
                    self.take_in(&app, &rooms, told).await;
                    if idle {
                        WHILE_IDLE
                    } else if waiting {
                        WHILE_WAITING
                    } else {
                        EVERY
                    }
                }
                Err(e) => {
                    self.missed(&app, &rooms, &e).await;
                    RETRY
                }
            };
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.changed.notified() => {}
            }
        }
    }

    async fn take_in(&self, app: &AppState, rooms: &[GuestRoom], told: Synced) {
        let before = {
            let mut heard = self.heard.lock().unwrap();
            if heard.failing.take().is_some() || !heard.ever {
                tracing::info!("The music server {} answers", self.peer.id);
            }
            heard.ever = true;
            std::mem::replace(&mut heard.last, told.clone())
        };
        let facts = |s: &Synced| (s.library, s.requests, s.share);
        let gains = |s: &Synced, e: &Entry| s.entries.get(&e.id).map(|news| (news.gain, news.album_gain));
        for room in rooms {
            let id = &room.channel_id;
            // Its library failed the room's listeners: as with this server's own (routes::music).
            if let Some(current) = room.current.as_ref().filter(|e| told.entries.get(&e.id).is_some_and(|news| news.down)) {
                pause(app, id, &current.id, "Paused: the library isn't answering").await;
                continue;
            }
            let news = facts(&before) != facts(&told) || room.soon().any(|e| gains(&before, e) != gains(&told, e));
            if news {
                let state = app.music.rooms.get(id).await;
                broadcast(app, id, &state).await;
            }
        }
    }

    async fn missed(&self, app: &AppState, rooms: &[GuestRoom], e: &PeerError) {
        let failing = {
            let mut heard = self.heard.lock().unwrap();
            if heard.failing.is_none() {
                tracing::warn!("The music server {} doesn't answer: {e}", self.peer.id);
            }
            heard.failing.get_or_insert_with(Instant::now).elapsed()
        };
        if failing < GONE_AFTER {
            return;
        }
        for room in rooms {
            if let Some(current) = room.current.as_ref().filter(|e| e.server == self.peer.id) {
                pause(app, &room.channel_id, &current.id, &format!("Paused: {}", lower_first(&self.not_answering()))).await;
            }
        }
    }
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| first.to_lowercase().chain(chars).collect())
}

/// The rooms with something of `server_id`'s on, or among the next two.
async fn rooms_of(app: &AppState, server_id: &str) -> Vec<GuestRoom> {
    let mut rooms = Vec::new();
    for (channel_id, current, next) in app.music.rooms.heads().await {
        if current.iter().chain(&next).any(|e| e.server == server_id) {
            rooms.push(guest_room(app, &channel_id, current, next).await);
        }
    }
    rooms
}

/// A room as another server is told of it.
pub async fn guest_room(app: &AppState, channel_id: &str, current: Option<Entry>, next: Vec<Entry>) -> GuestRoom {
    let people = app.gateway.voice_channel_participants(channel_id).await;
    GuestRoom {
        channel_id: channel_id.to_string(),
        current,
        next,
        listeners: people.into_iter().map(|p| p.user_id).collect(),
    }
}

/// Pauses a room whose current track can't be heard, and says why. One that is still waiting for
/// its audio just says why.
async fn pause(app: &AppState, channel_id: &str, entry_id: &str, why: &str) {
    let now = now_ms();
    let paused = app
        .music
        .rooms
        .update(channel_id, |room| {
            let Some(current) = room.current.as_ref().filter(|c| c.entry.id == entry_id) else {
                return false;
            };
            if !(room.is_playing() || (current.loading && room.notice.is_none())) {
                return false;
            }
            room.pause(now, None);
            room.say(why, now);
            true
        })
        .await;
    match paused {
        Ok((true, state)) => broadcast(app, channel_id, &state).await,
        Ok((false, _)) => {}
        Err(e) => tracing::error!("Pausing the music of {channel_id}: {e}"),
    }
}

/// The server admins want `channel_id`'s music from, by id: its own choice, the community's, or
/// this one. A choice that is no longer in the list counts as none. It is where searches go and
/// new tracks come from; those already in the queue stay whose they are.
pub async fn chosen(app: &AppState, channel_id: &str) -> sqlx::Result<String> {
    let music = &app.music;
    if music.remotes.is_empty() {
        return Ok(music.own.clone());
    }
    let choices: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT c.music_server, s.music_server FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
    )
    .bind(channel_id)
    .fetch_optional(&app.db)
    .await?;
    let (own, default) = choices.unwrap_or_default();
    let there = |id: &String| *id == music.own || music.remote(id).is_some();
    Ok(own.filter(there).or(default.filter(there)).unwrap_or_else(|| music.own.clone()))
}

/// The people in these rooms hear of a new choice: what their search and requests now reach.
pub async fn choice_changed(app: &AppState, channel_ids: &[String]) {
    for channel_id in channel_ids {
        let state = app.music.rooms.get(channel_id).await;
        broadcast(app, channel_id, &state).await;
    }
}
