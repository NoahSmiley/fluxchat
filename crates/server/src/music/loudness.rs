//! Volume matching: how loud each track is, measured once by the server and kept in
//! `music_loudness`, and the gain that brings it to everyone's level. Library tracks are measured
//! from their original file, YouTube videos from the audio the server fetched, both the same way
//! (EBU R128 with its true-peak meter, crate::music::ffmpeg), so the two sources agree. A track
//! waits for its measurement before it starts (about a second, alongside its Opus copy or after
//! its fetch), so its level is the same from its first moment to its last, for every listener.
//!
//! The gain brings a track to [`TARGET_LUFS`] (Spotify's -14), applied by the player as one plain
//! multiplier: nothing limits or compresses, the stream itself is untouched. As Spotify does, a
//! quiet track is turned up only until its true peak reaches [`PEAK_CEILING`] (-1 dBTP, room for
//! the Opus copy's overshoot), and by [`MAX_BOOST`] at most; a loud one turned down is turned down
//! further only where its peak would still be over full scale, so no track's true peak ever ends
//! above 0 dBTP: nothing clips. A track that couldn't be measured keeps Jellyfin's figure (the
//! library's own R128 measure, to -18 LUFS) moved to the target, turned down only.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use sqlx::SqlitePool;
use tokio::sync::Semaphore;

use super::ffmpeg::{Ffmpeg, Measured};
use super::library::Library;
use super::room::Source;

/// The level every track is brought to, in LUFS.
pub const TARGET_LUFS: f32 = -14.0;
/// The highest a track turned up may peak (true peak, dBTP).
pub const PEAK_CEILING: f32 = -1.0;
/// Full scale: no track's true peak ends above it.
const FULL_SCALE: f32 = 0.0;
/// The most a quiet track is turned up, in dB.
pub const MAX_BOOST: f32 = 12.0;
/// What Jellyfin's gains (`NormalizationGain`) bring a track to, in LUFS.
pub const JELLYFIN_LUFS: f32 = -18.0;
/// Measurements at once: each is ffmpeg decoding a whole track, at a few hundred times its speed.
const AT_ONCE: usize = 2;

/// The gain for a measured track, in dB.
pub fn gain(m: Measured) -> f32 {
    limited(TARGET_LUFS - m.integrated, m)
}

/// The gain for a measured track played in its album's order: the album's loudness (Jellyfin's,
/// the same R128 measure over the whole album) brought to the target, under this track's own peak.
pub fn album_gain(jellyfin_album_gain: f32, m: Measured) -> f32 {
    limited(jellyfin_album_gain + TARGET_LUFS - JELLYFIN_LUFS, m)
}

/// A gain from Jellyfin's alone (the track unmeasured): moved to the target, and only ever down,
/// since no peak is known to turn it up against.
pub fn from_jellyfin(jellyfin_gain: f32) -> f32 {
    (jellyfin_gain + TARGET_LUFS - JELLYFIN_LUFS).min(0.0)
}

fn limited(gain: f32, m: Measured) -> f32 {
    if gain > 0.0 {
        // Up only as far as its peak has room under the ceiling (none: as it is).
        gain.min((PEAK_CEILING - m.true_peak).max(0.0)).min(MAX_BOOST)
    } else {
        // Down, and further only where its peak would still be over full scale.
        gain.min(FULL_SCALE - m.true_peak)
    }
}

/// Where a track's measurement stands.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Level {
    Measuring,
    Measured(Measured),
    /// It couldn't be measured (no ffmpeg, no audio, silence, Jellyfin failing): tried again after
    /// a restart.
    Unmeasured,
}

/// What a measurement reads.
pub enum Input {
    /// A file on the server's disk (a fetched YouTube video).
    File(PathBuf),
    /// A library item's original file, from Jellyfin.
    Library(Arc<Library>),
}

type Key = (Source, String);

pub struct Loudness {
    db: SqlitePool,
    ffmpeg: Arc<Ffmpeg>,
    levels: Mutex<HashMap<Key, Level>>,
    slots: Arc<Semaphore>,
    /// Counts measurements that ended: rooms playing are sent their entries' new gains.
    ended: AtomicU64,
}

impl Loudness {
    pub fn new(db: SqlitePool, ffmpeg: Arc<Ffmpeg>) -> Self {
        Self { db, ffmpeg, levels: Mutex::default(), slots: Arc::new(Semaphore::new(AT_ONCE)), ended: AtomicU64::new(0) }
    }

    /// Where the measurement of `id` stands, starting it from `input` (asked for only then) unless
    /// it is known or under way. One measured before is read from the database.
    pub fn level(self: &Arc<Self>, source: Source, id: &str, input: impl FnOnce() -> Option<Input>) -> Level {
        let key = (source, id.to_string());
        let mut levels = self.levels.lock().unwrap();
        if let Some(level) = levels.get(&key) {
            return *level;
        }
        // Without ffmpeg nothing can be measured, nor waited for.
        let Some(input) = input().filter(|_| self.ffmpeg.available()) else {
            return Level::Unmeasured;
        };
        levels.insert(key.clone(), Level::Measuring);
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let level = match this.kept(&key).await {
                Some(measured) => Level::Measured(measured),
                None => this.measure(&key, input).await,
            };
            this.levels.lock().unwrap().insert(key, level);
            this.ended.fetch_add(1, Ordering::Relaxed);
        });
        Level::Measuring
    }

    /// The measurement of `id` if there is one, starting nothing: for what clients are sent.
    pub fn known(&self, source: Source, id: &str) -> Option<Measured> {
        match self.levels.lock().unwrap().get(&(source, id.to_string())) {
            Some(Level::Measured(measured)) => Some(*measured),
            _ => None,
        }
    }

    /// How many measurements have ended: when it moves, a gain clients were sent may have changed.
    pub fn ended(&self) -> u64 {
        self.ended.load(Ordering::Relaxed)
    }

    async fn kept(&self, (source, id): &Key) -> Option<Measured> {
        let row: Option<(f64, f64)> =
            sqlx::query_as(r#"SELECT integrated, true_peak FROM "music_loudness" WHERE source = ? AND source_id = ?"#)
                .bind(source.as_str())
                .bind(id)
                .fetch_optional(&self.db)
                .await
                .inspect_err(|e| tracing::warn!("Reading the loudness of {id}: {e}"))
                .ok()?;
        row.map(|(integrated, true_peak)| Measured { integrated: integrated as f32, true_peak: true_peak as f32 })
    }

    async fn measure(&self, key: &Key, input: Input) -> Level {
        let Ok(_slot) = self.slots.acquire().await else {
            return Level::Unmeasured;
        };
        let (source, id) = key;
        let measured = match input {
            Input::File(path) => self.ffmpeg.measure_file(&path).await,
            Input::Library(library) => match library.original(id, None).await {
                Ok(body) => self.ffmpeg.measure_stream(body).await,
                Err(e) => {
                    tracing::warn!("Measuring library track {id}: Jellyfin: {e}");
                    None
                }
            },
        };
        let Some(measured) = measured else {
            tracing::warn!("{source:?} {id} couldn't be measured: it plays without volume matching");
            return Level::Unmeasured;
        };
        tracing::info!(
            "{source:?} {id}: {:.1} LUFS, true peak {:.1} dBTP, plays at {:+.1} dB",
            measured.integrated,
            measured.true_peak,
            gain(measured)
        );
        let stored = sqlx::query(
            r#"INSERT INTO "music_loudness" (source, source_id, integrated, true_peak, measured_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(source, source_id) DO UPDATE SET integrated = excluded.integrated, true_peak = excluded.true_peak,
               measured_at = excluded.measured_at"#,
        )
        .bind(source.as_str())
        .bind(id)
        .bind(f64::from(measured.integrated))
        .bind(f64::from(measured.true_peak))
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&self.db)
        .await;
        if let Err(e) = stored {
            tracing::warn!("Keeping the loudness of {id}: {e}");
        }
        Level::Measured(measured)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(integrated: f32, true_peak: f32) -> Measured {
        Measured { integrated, true_peak }
    }

    #[track_caller]
    fn db(got: f32, want: f32) {
        assert!((got - want).abs() < 1e-4, "{got} dB, not {want}");
    }

    // Figures from YouTube audio on the production server (2026-12-12), and the library's middle.
    #[test]
    fn a_track_comes_to_minus_14_lufs_and_never_clips() {
        // A loud master (the library's middle is about -10.7 LUFS) comes down to the target.
        db(gain(m(-10.0, 0.5)), -4.0);
        // So does a YouTube upload as loud, its Opus peaking above full scale.
        db(gain(m(-7.8, 2.2)), -6.2);
        // A quiet one comes up as far as its peak allows: -20.9 LUFS peaking at -7 dBTP gets +6 of
        // the 6.9 it is short; -20 LUFS peaking at -5 gets +4, not +6; -18 peaking at -10, all 4.
        db(gain(m(-20.9, -7.0)), 6.0);
        db(gain(m(-20.0, -5.0)), 4.0);
        db(gain(m(-18.0, -10.0)), 4.0);
        // A quiet one already peaking at full scale stays as it is: up would clip, down would only
        // take it further from the rest.
        db(gain(m(-17.3, 0.2)), 0.0);
        db(gain(m(-14.5, 0.3)), 0.0);
        // Down to the target with its peak under full scale; one that would still peak over it
        // (more than 14 dB above its loudness) comes down that much further.
        db(gain(m(-13.1, 0.8)), -0.9);
        db(gain(m(-13.0, 1.5)), -1.5);
        // A very quiet one is turned up at most 12 dB.
        db(gain(m(-40.0, -30.0)), 12.0);
    }

    #[test]
    fn album_order_takes_the_albums_level_under_the_tracks_peak() {
        // An album Jellyfin measured at -11 LUFS (gain -7 to -18): -3 dB to -14.
        db(album_gain(-7.0, m(-9.0, -0.5)), -3.0);
        // A quiet album, limited by this track's own peak.
        db(album_gain(2.0, m(-21.0, -3.0)), 2.0);
    }

    #[test]
    fn jellyfins_figure_alone_only_ever_turns_a_track_down() {
        db(from_jellyfin(-9.5), -5.5);
        db(from_jellyfin(-2.0), 0.0);
        // Jellyfin's +52 dB for a silent track stays where it is.
        db(from_jellyfin(52.0), 0.0);
    }
}
