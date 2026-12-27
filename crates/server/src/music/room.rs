//! A voice room's music: the queue and the timeline everyone plays to. The server owns the
//! timeline: `started_at` is the server time (ms) at which the current track's position 0 plays,
//! so position = now - started_at; while paused, `paused_at` is the position. Starts are
//! scheduled a moment ahead so every listener can buffer and begin together, and a track that
//! ends hands over to the next at the exact instant it ends.
//!
//! These are plain functions of the state and the time (tested below); `Rooms` keeps every
//! room's state in memory and in SQLite (`music_rooms`), so the music outlives a restart.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use super::library::Quality;

/// How far ahead a new track starts: time for every listener to fetch and buffer its start.
pub const START_LEAD_MS: i64 = 1000;
/// How far ahead a resume or a seek takes effect (the audio is usually buffered already).
pub const RESUME_LEAD_MS: i64 = 300;
/// A hand-over found this late (the server was away) starts the next track afresh instead.
const LATE_HANDOVER_MS: i64 = 2000;
/// Entries in a room's queue, and per person.
pub const MAX_QUEUE: usize = 200;
pub const MAX_PER_PERSON: usize = 50;
/// How long a notice ("Skipped ...") stays shown.
pub const NOTICE_MS: i64 = 8000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Library,
    Youtube,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Library => "library",
            Source::Youtube => "youtube",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// The server it plays from, by id (crate::music::remote): the library it is of, or the one
    /// that fetches the video. Empty in entries from before there were several: this one.
    #[serde(default)]
    pub server: String,
    pub source: Source,
    /// The Jellyfin item id, or the YouTube video id.
    pub source_id: String,
    pub title: String,
    pub artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    pub duration_ms: u64,
    /// What the original is (library tracks); YouTube audio is whatever YouTube gives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<Quality>,
    /// The library item whose image is the cover.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Bytes of the original file, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Jellyfin's gain for a library track, in dB to -18 LUFS, as the room keeps it. Clients are
    /// sent the playback gain in its place (crate::music::loudness, `Music::entry_view`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gain: Option<f32>,
    /// The same for the track's whole album, for tracks played in album order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_gain: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    pub added_by: String,
    pub added_by_name: String,
}

impl Entry {
    /// What a second of the original costs on the wire, in bits: the library file's rate, or an
    /// estimate for YouTube audio (about 145 kbps Opus).
    pub fn bitrate(&self) -> u32 {
        if let Some(rate) = self.quality.as_ref().and_then(|q| q.bitrate) {
            return rate;
        }
        match (self.size, self.duration_ms) {
            (Some(size), ms) if ms > 0 => u32::try_from(size * 8 * 1000 / ms).unwrap_or(u32::MAX),
            _ if self.source == Source::Youtube => 160_000,
            _ => 1_411_200,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Current {
    pub entry: Entry,
    /// Server ms at which position 0 plays; None while paused or loading.
    pub started_at: Option<i64>,
    /// The position while paused.
    pub paused_at: Option<i64>,
    /// Waiting for its audio (a YouTube fetch); starts when it is ready.
    #[serde(default)]
    pub loading: bool,
    /// Who started it: played it now, added it to a quiet room, or skipped to it. None when it
    /// came up in turn (the one before ended, or couldn't be played). Older states have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by: Option<By>,
    /// Its last pause or resume, and whose; None until there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toggled: Option<Toggle>,
}

/// Someone who did something to a room's music.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct By {
    pub user_id: String,
    pub username: String,
}

impl By {
    /// Whoever added `entry`.
    pub fn adder(entry: &Entry) -> Self {
        Self { user_id: entry.added_by.clone(), username: entry.added_by_name.clone() }
    }
}

/// The current track's last pause or resume.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Toggle {
    /// A pause; false for a resume.
    pub paused: bool,
    /// Who; None when Flux paused it (nobody was left to hear it, the library stopped answering).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<By>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub text: String,
    pub at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomState {
    pub current: Option<Current>,
    pub queue: Vec<Entry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<Notice>,
}

/// Whether an entry's audio can be played now.
#[derive(Clone, Debug, PartialEq)]
pub enum Readiness {
    Ready,
    Waiting,
    Failed(String),
}

/// Why an addition was refused.
#[derive(Debug, PartialEq)]
pub enum Refusal {
    QueueFull,
    TooManyOfYours,
}

impl RoomState {
    /// The current track's position at `now`.
    pub fn position(&self, now: i64) -> Option<i64> {
        let current = self.current.as_ref()?;
        match (current.started_at, current.paused_at) {
            (Some(started), _) => Some((now - started).max(0)),
            (None, Some(paused)) => Some(paused),
            _ => Some(0),
        }
    }

    pub fn is_playing(&self) -> bool {
        self.current.as_ref().is_some_and(|c| c.started_at.is_some())
    }

    /// The entry after the current one.
    pub fn next(&self) -> Option<&Entry> {
        self.queue.first()
    }

    /// The current entry and the next two: what is got ready ahead.
    pub fn soon(&self) -> impl Iterator<Item = &Entry> {
        self.current.iter().map(|c| &c.entry).chain(self.queue.iter().take(2))
    }

    fn start(entry: Entry, at: i64, readiness: &Readiness, by: Option<By>) -> Current {
        let ready = *readiness == Readiness::Ready;
        Current {
            entry,
            started_at: ready.then_some(at),
            paused_at: None,
            loading: !ready,
            started_by: by,
            toggled: None,
        }
    }

    /// Adds `entry` to the end of the queue, or plays it now, started by whoever added it: on
    /// `play_now`, or when nothing is playing. A track playing now that is replaced is gone, as
    /// with a skip.
    pub fn add(&mut self, entry: Entry, play_now: bool, now: i64, readiness: &Readiness) -> Result<(), Refusal> {
        if self.queue.len() >= MAX_QUEUE {
            return Err(Refusal::QueueFull);
        }
        let theirs = self.queue.iter().filter(|e| e.added_by == entry.added_by).count();
        if theirs >= MAX_PER_PERSON {
            return Err(Refusal::TooManyOfYours);
        }
        if play_now || self.current.is_none() {
            let by = By::adder(&entry);
            self.current = Some(Self::start(entry, now + START_LEAD_MS, readiness, Some(by)));
        } else {
            self.queue.push(entry);
        }
        Ok(())
    }

    /// Takes an entry out: the current one is skipped, by `by`.
    pub fn remove(&mut self, entry_id: &str, now: i64, next_readiness: &Readiness, by: Option<By>) -> bool {
        if self.current.as_ref().is_some_and(|c| c.entry.id == entry_id) {
            self.skip(now, next_readiness, by);
            return true;
        }
        let before = self.queue.len();
        self.queue.retain(|e| e.id != entry_id);
        self.queue.len() != before
    }

    /// Pauses what plays, noting who did (None: Flux itself).
    pub fn pause(&mut self, now: i64, by: Option<By>) {
        let position = self.position(now);
        if let Some(current) = self.current.as_mut().filter(|c| c.started_at.is_some()) {
            current.paused_at = position.map(|p| p.min(current.entry.duration_ms as i64));
            current.started_at = None;
            current.toggled = Some(Toggle { paused: true, by });
        }
    }

    /// Plays on from where it paused, noting who did.
    pub fn resume(&mut self, now: i64, by: Option<By>) {
        if let Some(current) = self.current.as_mut().filter(|c| c.started_at.is_none() && !c.loading) {
            let position = current.paused_at.take().unwrap_or(0);
            current.started_at = Some(now + RESUME_LEAD_MS - position);
            current.toggled = Some(Toggle { paused: false, by });
        }
    }

    /// Moves the current track to `position_ms` (kept a second short of its end).
    pub fn seek(&mut self, position_ms: i64, now: i64) {
        if let Some(current) = self.current.as_mut().filter(|c| !c.loading) {
            let last = (current.entry.duration_ms as i64 - 1000).max(0);
            let position = position_ms.clamp(0, last);
            if current.started_at.is_some() {
                current.started_at = Some(now + RESUME_LEAD_MS - position);
            } else {
                current.paused_at = Some(position);
            }
        }
    }

    /// The next entry plays now (a moment ahead), started by `by` (None: it came up in turn), or
    /// nothing does.
    pub fn skip(&mut self, now: i64, next_readiness: &Readiness, by: Option<By>) {
        self.current = (!self.queue.is_empty())
            .then(|| self.queue.remove(0))
            .map(|entry| Self::start(entry, now + START_LEAD_MS, next_readiness, by));
    }

    pub fn say(&mut self, text: impl Into<String>, now: i64) {
        self.notice = Some(Notice { text: text.into(), at: now });
    }

    /// Moves time on: a loading track whose audio is ready starts, one whose audio failed is
    /// skipped with a notice, and a track that has ended hands over to the next at the instant it
    /// ended. Returns whether anything changed.
    pub fn tick(&mut self, now: i64, readiness: impl Fn(&Entry) -> Readiness) -> bool {
        let mut changed = false;
        if let Some(n) = &self.notice {
            if now - n.at > NOTICE_MS {
                self.notice = None;
                changed = true;
            }
        }
        // Several steps can be due at once (a restart over several short tracks).
        for _ in 0..8 {
            let Some(current) = self.current.as_ref() else { break };
            if current.loading {
                match readiness(&current.entry) {
                    Readiness::Ready => {
                        let current = self.current.as_mut().unwrap();
                        current.loading = false;
                        current.started_at = Some(now + START_LEAD_MS);
                        changed = true;
                    }
                    Readiness::Failed(why) => {
                        let title = current.entry.title.clone();
                        let next = self.next().map(&readiness).unwrap_or(Readiness::Waiting);
                        self.skip(now, &next, None);
                        self.say(format!("Skipped {title}: {why}"), now);
                        changed = true;
                        continue;
                    }
                    Readiness::Waiting => {}
                }
                break;
            }
            let Some(started) = current.started_at else { break };
            let end = started + current.entry.duration_ms as i64;
            if now < end {
                break;
            }
            let next = self.next().map(&readiness).unwrap_or(Readiness::Waiting);
            self.skip(now, &next, None);
            // Gapless: the next track's 0 is the instant the last one ended, unless that was long
            // ago (the server was away), when it starts afresh.
            if let Some(c) = self.current.as_mut().filter(|c| c.started_at.is_some()) {
                if now - end <= LATE_HANDOVER_MS {
                    c.started_at = Some(end);
                }
            }
            changed = true;
        }
        changed
    }
}

/// Every room's music, in memory and in SQLite.
pub struct Rooms {
    db: SqlitePool,
    rooms: tokio::sync::Mutex<HashMap<String, RoomState>>,
}

impl Rooms {
    pub fn new(db: SqlitePool) -> Self {
        Self {
            db,
            rooms: tokio::sync::Mutex::default(),
        }
    }

    /// Reads what the database has (rooms deleted at startup took theirs with them).
    pub async fn load(&self) -> sqlx::Result<usize> {
        let rows: Vec<(String, String)> = sqlx::query_as(r#"SELECT channel_id, state FROM "music_rooms""#)
            .fetch_all(&self.db)
            .await?;
        let mut rooms = self.rooms.lock().await;
        for (channel_id, state) in rows {
            match serde_json::from_str(&state) {
                Ok(state) => {
                    rooms.insert(channel_id, state);
                }
                Err(e) => tracing::warn!("Unreadable music state of {channel_id}: {e}"),
            }
        }
        Ok(rooms.len())
    }

    pub async fn get(&self, channel_id: &str) -> RoomState {
        self.rooms.lock().await.get(channel_id).cloned().unwrap_or_default()
    }

    /// Changes a room's state with `change` and stores it; returns the new state when the change
    /// was made (`change` returned true) and stored.
    pub async fn update<T>(
        &self,
        channel_id: &str,
        change: impl FnOnce(&mut RoomState) -> T,
    ) -> sqlx::Result<(T, RoomState)> {
        let mut rooms = self.rooms.lock().await;
        let mut state = rooms.get(channel_id).cloned().unwrap_or_default();
        let answer = change(&mut state);
        if rooms.get(channel_id) != Some(&state) {
            self.store(channel_id, &state).await?;
            rooms.insert(channel_id.to_string(), state.clone());
        }
        Ok((answer, state))
    }

    /// Runs `tick` over every room that has something on; returns the rooms that changed.
    pub async fn tick_all(&self, mut tick: impl FnMut(&str, &mut RoomState) -> bool) -> Vec<(String, RoomState)> {
        let mut rooms = self.rooms.lock().await;
        let mut changed = Vec::new();
        let mut gone = Vec::new();
        for (channel_id, state) in rooms.iter_mut() {
            if state.current.is_none() && state.notice.is_none() {
                continue;
            }
            if tick(channel_id, state) {
                match self.store(channel_id, state).await {
                    Ok(()) => changed.push((channel_id.clone(), state.clone())),
                    // The channel is gone (a room cleaned up): so is its music.
                    Err(sqlx::Error::Database(e)) if e.is_foreign_key_violation() => gone.push(channel_id.clone()),
                    Err(e) => tracing::error!("Storing the music of {channel_id}: {e}"),
                }
            }
        }
        for channel_id in gone {
            rooms.remove(&channel_id);
        }
        changed
    }

    async fn store(&self, channel_id: &str, state: &RoomState) -> sqlx::Result<()> {
        if state.current.is_none() && state.queue.is_empty() {
            sqlx::query(r#"DELETE FROM "music_rooms" WHERE channel_id = ?"#)
                .bind(channel_id)
                .execute(&self.db)
                .await?;
            return Ok(());
        }
        let json = serde_json::to_string(state).map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
        sqlx::query(
            r#"INSERT INTO "music_rooms" (channel_id, state, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(channel_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at"#,
        )
        .bind(channel_id)
        .bind(json)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&self.db)
        .await?;
        Ok(())
    }

    /// Each room that has something on: its current entry and the next two.
    pub async fn heads(&self) -> Vec<(String, Option<Entry>, Vec<Entry>)> {
        let rooms = self.rooms.lock().await;
        let on = rooms.iter().filter(|(_, s)| s.current.is_some());
        on.map(|(id, s)| (id.clone(), s.current.as_ref().map(|c| c.entry.clone()), s.queue.iter().take(2).cloned().collect()))
            .collect()
    }

    /// Channels with a track playing.
    pub async fn playing(&self) -> Vec<String> {
        let rooms = self.rooms.lock().await;
        rooms.iter().filter(|(_, s)| s.is_playing()).map(|(id, _)| id.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, by: &str, seconds: u64) -> Entry {
        Entry {
            id: id.into(),
            server: String::new(),
            source: Source::Library,
            source_id: format!("item-{id}"),
            title: format!("Song {id}"),
            artist: "Artist".into(),
            album: None,
            duration_ms: seconds * 1000,
            quality: None,
            image: None,
            size: None,
            gain: None,
            album_gain: None,
            album_id: None,
            added_by: by.into(),
            added_by_name: by.into(),
        }
    }

    const READY: Readiness = Readiness::Ready;

    #[test]
    fn the_first_track_starts_a_second_ahead_and_the_rest_queue() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 200), false, 10_000, &READY).unwrap();
        room.add(entry("b", "u1", 200), false, 10_500, &READY).unwrap();
        let current = room.current.as_ref().unwrap();
        assert_eq!((current.entry.id.as_str(), current.started_at), ("a", Some(11_000)));
        assert_eq!(room.queue.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert_eq!(room.position(10_500), Some(0), "not started yet reads as 0");
        assert_eq!(room.position(13_000), Some(2_000));
    }

    #[test]
    fn play_now_replaces_the_current_track() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 200), false, 0, &READY).unwrap();
        room.add(entry("b", "u1", 200), false, 0, &READY).unwrap();
        room.add(entry("c", "u2", 200), true, 5_000, &READY).unwrap();
        assert_eq!(room.current.as_ref().unwrap().entry.id, "c");
        assert_eq!(room.current.as_ref().unwrap().started_at, Some(6_000));
        assert_eq!(room.queue.len(), 1, "b still waits");
    }

    #[test]
    fn pause_resume_and_seek_move_the_timeline() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 200), false, 0, &READY).unwrap(); // position 0 at 1000
        room.pause(31_000, None);
        assert_eq!(room.current.as_ref().unwrap().paused_at, Some(30_000));
        assert!(!room.is_playing());
        assert_eq!(room.position(99_000), Some(30_000), "paused holds its place");
        room.resume(50_000, None);
        assert_eq!(room.position(50_300), Some(30_000), "resumes where it paused, 300 ms ahead");
        room.seek(120_000, 60_000);
        assert_eq!(room.position(60_300), Some(120_000));
        room.seek(500_000, 61_000);
        assert_eq!(room.position(61_300), Some(199_000), "a second short of the end at most");
        room.pause(70_000, None);
        room.seek(-5, 71_000);
        assert_eq!(room.position(80_000), Some(0));
    }

    #[test]
    fn a_track_that_ends_hands_over_at_the_instant_it_ended() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 10), false, 0, &READY).unwrap(); // plays 1000..11000
        room.add(entry("b", "u1", 10), false, 0, &READY).unwrap();
        assert!(!room.tick(10_999, |_| READY));
        assert!(room.tick(11_200, |_| READY));
        let current = room.current.as_ref().unwrap();
        assert_eq!((current.entry.id.as_str(), current.started_at), ("b", Some(11_000)), "gapless");
        // The last track ends: nothing plays.
        assert!(room.tick(21_050, |_| READY));
        assert!(room.current.is_none());
    }

    #[test]
    fn a_late_hand_over_starts_the_next_track_afresh() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 10), false, 0, &READY).unwrap();
        room.add(entry("b", "u1", 100), false, 0, &READY).unwrap();
        room.tick(60_000, |_| READY);
        assert_eq!(room.current.as_ref().unwrap().started_at, Some(61_000));
    }

    #[test]
    fn a_youtube_track_waits_for_its_audio_then_starts_or_is_skipped() {
        let mut room = RoomState::default();
        let mut video = entry("v", "u1", 100);
        video.source = Source::Youtube;
        room.add(video, false, 0, &Readiness::Waiting).unwrap();
        room.add(entry("b", "u1", 100), false, 0, &READY).unwrap();
        assert!(room.current.as_ref().unwrap().loading);
        assert_eq!(room.position(5_000), Some(0));
        assert!(!room.tick(5_000, |_| Readiness::Waiting));
        room.pause(5_100, None);
        assert!(room.current.as_ref().unwrap().loading, "a pause doesn't start it");
        assert!(room.tick(6_000, |_| READY));
        assert_eq!(room.current.as_ref().unwrap().started_at, Some(7_000));

        let mut room = RoomState::default();
        let mut video = entry("v", "u1", 100);
        video.source = Source::Youtube;
        room.add(video, false, 0, &Readiness::Waiting).unwrap();
        room.add(entry("b", "u1", 100), false, 0, &READY).unwrap();
        assert!(room.tick(9_000, |e| if e.id == "v" { Readiness::Failed("YouTube wouldn't give it".into()) } else { READY }));
        assert_eq!(room.current.as_ref().unwrap().entry.id, "b");
        assert_eq!(room.notice.as_ref().unwrap().text, "Skipped Song v: YouTube wouldn't give it");
        assert!(room.tick(9_000 + NOTICE_MS + 1, |_| READY), "the notice goes");
        assert!(room.notice.is_none());
    }

    #[test]
    fn removing_the_current_entry_skips_and_others_just_leave() {
        let mut room = RoomState::default();
        for id in ["a", "b", "c"] {
            room.add(entry(id, "u1", 100), false, 0, &READY).unwrap();
        }
        assert!(room.remove("c", 5_000, &READY, None));
        assert!(room.remove("a", 5_000, &READY, None));
        assert_eq!(room.current.as_ref().unwrap().entry.id, "b");
        assert!(room.queue.is_empty());
        assert!(!room.remove("zzz", 5_000, &READY, None));
    }

    #[test]
    fn queues_hold_two_hundred_entries_and_fifty_per_person() {
        let mut room = RoomState::default();
        room.add(entry("now", "u0", 100), false, 0, &READY).unwrap();
        for i in 0..MAX_PER_PERSON {
            room.add(entry(&format!("x{i}"), "u1", 100), false, 0, &READY).unwrap();
        }
        assert_eq!(room.add(entry("one-more", "u1", 100), false, 0, &READY), Err(Refusal::TooManyOfYours));
        for p in 2..=4 {
            for i in 0..MAX_PER_PERSON {
                room.add(entry(&format!("{p}-{i}"), &format!("u{p}"), 100), false, 0, &READY).unwrap();
            }
        }
        assert_eq!(room.queue.len(), MAX_QUEUE);
        assert_eq!(room.add(entry("late", "u9", 100), false, 0, &READY), Err(Refusal::QueueFull));
    }

    fn by(id: &str) -> Option<By> {
        Some(By { user_id: id.into(), username: id.into() })
    }

    #[test]
    fn the_track_playing_says_who_started_paused_and_resumed_it() {
        let mut room = RoomState::default();
        room.add(entry("a", "u1", 100), false, 0, &READY).unwrap();
        room.add(entry("b", "u2", 100), false, 0, &READY).unwrap();
        room.add(entry("c", "u2", 100), false, 0, &READY).unwrap();
        let current = room.current.as_ref().unwrap();
        assert_eq!(current.started_by, by("u1"), "added to a quiet room: its adder started it");
        assert_eq!(current.toggled, None);

        room.pause(10_000, by("u3"));
        assert_eq!(room.current.as_ref().unwrap().toggled, Some(Toggle { paused: true, by: by("u3") }));
        room.pause(11_000, by("u4"));
        assert_eq!(room.current.as_ref().unwrap().toggled.as_ref().unwrap().by, by("u3"), "a pause of a paused track is no pause");
        room.resume(12_000, by("u4"));
        assert_eq!(room.current.as_ref().unwrap().toggled, Some(Toggle { paused: false, by: by("u4") }));
        assert_eq!(room.current.as_ref().unwrap().started_by, by("u1"), "a resume doesn't change who started it");

        // A skip starts the next one, by whoever skipped; its pauses start afresh.
        room.skip(20_000, &READY, by("u4"));
        let current = room.current.as_ref().unwrap();
        assert_eq!((current.entry.id.as_str(), &current.started_by, &current.toggled), ("b", &by("u4"), &None));
        // One that ends hands over to the next, which came up in turn.
        assert!(room.tick(21_000 + 100_000, |_| READY));
        let current = room.current.as_ref().unwrap();
        assert_eq!((current.entry.id.as_str(), &current.started_by), ("c", &None));
        // Played now: by whoever added it. Flux's own pause names nobody.
        room.add(entry("d", "u5", 100), true, 130_000, &READY).unwrap();
        assert_eq!(room.current.as_ref().unwrap().started_by, by("u5"));
        room.pause(140_000, None);
        assert_eq!(room.current.as_ref().unwrap().toggled, Some(Toggle { paused: true, by: None }));
        // Taking out the one playing is a skip by whoever took it out.
        room.add(entry("e", "u1", 100), false, 141_000, &READY).unwrap();
        assert!(room.remove("d", 142_000, &READY, by("u2")));
        assert_eq!(room.current.as_ref().unwrap().started_by, by("u2"));
    }

    #[test]
    fn a_state_stored_before_attribution_still_reads() {
        let stored = r#"{"current":{"entry":{"id":"a","source":"library","sourceId":"t1","title":"A","artist":"B",
            "durationMs":1000,"addedBy":"u1","addedByName":"maya"},"startedAt":5,"pausedAt":null,"loading":false},"queue":[]}"#;
        let state: RoomState = serde_json::from_str(stored).unwrap();
        let current = state.current.unwrap();
        assert_eq!((current.started_by, current.toggled), (None, None));
        // And nothing new is written for a track nobody started or paused.
        let mut room = RoomState::default();
        room.skip(0, &READY, None);
        room.queue.push(entry("x", "u1", 10));
        room.skip(0, &READY, None);
        let json = serde_json::to_value(&room).unwrap();
        assert!(json["current"].get("startedBy").is_none() && json["current"].get("toggled").is_none(), "{json}");
    }

    #[test]
    fn what_a_second_costs_comes_from_the_file() {
        let mut e = entry("a", "u1", 200);
        e.quality = Some(Quality { bitrate: Some(900_000), ..Default::default() });
        assert_eq!(e.bitrate(), 900_000);
        e.quality = None;
        e.size = Some(25_000_000);
        assert_eq!(e.bitrate(), 1_000_000);
        e.size = None;
        e.source = Source::Youtube;
        assert_eq!(e.bitrate(), 160_000);
    }
}
