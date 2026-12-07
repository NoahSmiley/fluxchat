//! Copies of library tracks that the server makes with ffmpeg from the original file (fetched from
//! Jellyfin), kept in UPLOAD_DIR/music-cache/copies (swept like the YouTube cache) and served by
//! range like any file:
//!
//! - Opus at 256 kbps, stereo, 48 kHz, full band: what every listener hears unless they choose
//!   lossless. Made for every library track that plays, ahead of time for the next ones.
//! - For a lossless listener, a CD-quality FLAC original as it is: its frames copied, the audio
//!   bit for bit, into an MP4 whose index is at its start. A browser seeking in a bare FLAC (ffmpeg
//!   writes no seek table) bisects it with a request a step: through Jellyfin that took 3 to 7 s;
//!   in the MP4, one request.
//! - CD-quality FLAC, in the same MP4, for a lossless listener when the original isn't one
//!   already: 16-bit, stereo, 44.1 kHz for the 44.1 family (88.2, 176.4) and 48 kHz for the rest
//!   (96, 192), from hi-res, multichannel, ALAC or WAV originals. Resampled with soxr where ffmpeg
//!   has it, the step to 16 bits dithered (high-passed triangular).
//!
//! Neither is ever loudness-processed: gain is the player's, one clean multiplier per track.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{watch, Semaphore};

use super::ffmpeg::Ffmpeg;
use super::library::Library;
use super::youtube::{on_disk, still_good, FetchState};

/// What an Opus copy carries.
pub const OPUS_BITRATE: u32 = 256_000;
/// The copies kept at most: an Opus copy is about 8 MB, a CD-quality one about 30.
pub const CACHE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Copies made at once, in all.
const AT_ONCE: usize = 2;
/// A copy that takes longer than this has failed (a 10-minute track takes seconds).
const TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Opus,
    /// The original FLAC's frames, as they are.
    Flac,
    /// 16-bit FLAC at this sample rate.
    Cd { rate: u32 },
}

impl Kind {
    /// The copy's name in the cache, by the Jellyfin item it is made from.
    pub fn id(self, item: &str) -> String {
        match self {
            Kind::Opus => format!("{item}-opus"),
            Kind::Flac => format!("{item}-flac"),
            Kind::Cd { rate } => format!("{item}-cd{rate}"),
        }
    }

    fn ext(self) -> &'static str {
        match self {
            Kind::Opus => "ogg",
            Kind::Flac | Kind::Cd { .. } => "m4a",
        }
    }

    /// The CD-quality rate for an original at `sample_rate`: 44.1 kHz for its family, else 48.
    pub fn cd_for(sample_rate: Option<u32>) -> Kind {
        let rate = if sample_rate.is_some_and(|r| r % 44_100 == 0) { 44_100 } else { 48_000 };
        Kind::Cd { rate }
    }
}

pub struct Copies {
    pub dir: PathBuf,
    ffmpeg: Arc<Ffmpeg>,
    slots: Semaphore,
    jobs: Mutex<HashMap<String, watch::Receiver<FetchState>>>,
}

impl Copies {
    pub fn new(dir: PathBuf, ffmpeg: Arc<Ffmpeg>) -> Self {
        Self {
            dir,
            ffmpeg,
            slots: Semaphore::new(AT_ONCE),
            jobs: Mutex::default(),
        }
    }

    /// Where the `kind` copy of `item` stands, starting it unless it is on disk or under way.
    pub fn get(self: &Arc<Self>, library: &Arc<Library>, item: &str, kind: Kind) -> watch::Receiver<FetchState> {
        self.get_with(library, item, kind, false)
    }

    /// The same, trying a failed copy again: a listener is asking for it.
    pub fn get_again(self: &Arc<Self>, library: &Arc<Library>, item: &str, kind: Kind) -> watch::Receiver<FetchState> {
        self.get_with(library, item, kind, true)
    }

    fn get_with(self: &Arc<Self>, library: &Arc<Library>, item: &str, kind: Kind, retry_failed: bool) -> watch::Receiver<FetchState> {
        let id = kind.id(item);
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(rx) = jobs.get(&id).filter(|rx| still_good(&rx.borrow(), retry_failed)) {
            return rx.clone();
        }
        let initial = on_disk(&self.dir, &id).unwrap_or(FetchState::Fetching);
        let (tx, rx) = watch::channel(initial.clone());
        jobs.insert(id.clone(), rx.clone());
        if initial == FetchState::Fetching {
            let (this, library, item) = (Arc::clone(self), Arc::clone(library), item.to_string());
            tokio::spawn(async move {
                let state = match tokio::time::timeout(TIMEOUT, this.make(&library, &item, kind)).await {
                    Ok(Ok(state)) => state,
                    Ok(Err(why)) => FetchState::Failed(why),
                    Err(_) => FetchState::Failed("making it took too long".into()),
                };
                if let FetchState::Failed(why) = &state {
                    tracing::warn!("{kind:?} copy of library track {item}: {why}");
                }
                let _ = tx.send(state);
            });
        }
        rx
    }

    async fn make(&self, library: &Library, item: &str, kind: Kind) -> Result<FetchState, String> {
        let _slot = self.slots.acquire().await.map_err(|e| e.to_string())?;
        tokio::fs::create_dir_all(&self.dir).await.map_err(|e| e.to_string())?;
        let id = kind.id(item);
        let path = self.dir.join(format!("{id}.{}", kind.ext()));
        let part = self.dir.join(format!("{id}.{}.part", kind.ext()));
        let original = library.original(item, None).await.map_err(|e| format!("Jellyfin: {e}"))?;
        let mut child = Command::new(&self.ffmpeg.binary)
            .args(self.args(kind, &part))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("ffmpeg not available: {e}"))?;
        let mut stdin = child.stdin.take().ok_or("no stdin")?;
        let mut stderr = child.stderr.take().ok_or("no stderr")?;
        let errors = tokio::spawn(async move {
            let mut text = Vec::new();
            let _ = stderr.read_to_end(&mut text).await;
            text
        });
        // The original goes in as it arrives; ffmpeg may stop reading early on an error.
        let mut body = original.bytes_stream();
        let mut fed = Ok(());
        while let Some(chunk) = body.next().await {
            match chunk {
                Ok(bytes) => {
                    if stdin.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    fed = Err(format!("Jellyfin: {e}"));
                    break;
                }
            }
        }
        drop(stdin);
        let status = child.wait().await.map_err(|e| e.to_string())?;
        let errors = errors.await.unwrap_or_default();
        fed?;
        if !status.success() {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(format!("ffmpeg: {}", super::youtube::tail(&errors)));
        }
        let size = tokio::fs::metadata(&part).await.map_err(|e| e.to_string())?.len();
        if size == 0 {
            return Err("ffmpeg wrote nothing".into());
        }
        tokio::fs::rename(&part, &path).await.map_err(|e| e.to_string())?;
        let done = serde_json::json!({ "ext": kind.ext(), "size": size });
        tokio::fs::write(self.dir.join(format!("{id}.done")), done.to_string())
            .await
            .map_err(|e| e.to_string())?;
        Ok(FetchState::Ready { path, size, mime: if kind == Kind::Opus { "audio/ogg" } else { "audio/mp4" } })
    }

    /// ffmpeg's arguments: the original on stdin, the copy to `out`.
    fn args(&self, kind: Kind, out: &Path) -> Vec<String> {
        let resampler = self.ffmpeg.resampler();
        let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y", "-i", "pipe:0", "-map", "0:a:0"]
            .iter()
            .chain(&["-vn", "-sn", "-dn", "-map_metadata", "-1"])
            .map(|s| s.to_string())
            .collect();
        match kind {
            Kind::Opus => args.extend(
                [
                    "-af",
                    &format!("aresample={resampler}:osr=48000:ochl=stereo"),
                    "-c:a",
                    "libopus",
                    "-b:a",
                    "256k",
                    "-vbr",
                    "on",
                    "-compression_level",
                    "10",
                    "-application",
                    "audio",
                    "-f",
                    "ogg",
                ]
                .map(String::from),
            ),
            Kind::Flac => args.extend(["-c:a", "copy", "-strict", "-2", "-f", "mp4", "-movflags", "+faststart"].map(String::from)),
            Kind::Cd { rate } => args.extend(
                [
                    "-af",
                    &format!("aresample={resampler}:osr={rate}:osf=s16:ochl=stereo:dither_method=triangular_hp"),
                    "-c:a",
                    "flac",
                    "-compression_level",
                    "8",
                    "-strict",
                    "-2",
                    "-f",
                    "mp4",
                    "-movflags",
                    "+faststart",
                ]
                .map(String::from),
            ),
        }
        args.push(out.display().to_string());
        args
    }

    /// Copies being made now, which the sweep leaves alone.
    pub fn in_flight(&self) -> Vec<String> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, rx)| *rx.borrow() == FetchState::Fetching)
            .map(|(id, _)| id.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hi_res_comes_down_to_its_own_family() {
        assert_eq!(Kind::cd_for(Some(96_000)), Kind::Cd { rate: 48_000 });
        assert_eq!(Kind::cd_for(Some(192_000)), Kind::Cd { rate: 48_000 });
        assert_eq!(Kind::cd_for(Some(88_200)), Kind::Cd { rate: 44_100 });
        assert_eq!(Kind::cd_for(Some(176_400)), Kind::Cd { rate: 44_100 });
        assert_eq!(Kind::cd_for(Some(44_100)), Kind::Cd { rate: 44_100 });
        assert_eq!(Kind::cd_for(None), Kind::Cd { rate: 48_000 });
    }

    #[test]
    fn copies_are_opus_256_or_dithered_16_bit_flac() {
        let copies = Copies::new(PathBuf::from("/tmp"), Arc::new(Ffmpeg::new("ffmpeg".into())));
        let opus = copies.args(Kind::Opus, Path::new("/tmp/x.ogg")).join(" ");
        for part in ["-i pipe:0", "osr=48000", "ochl=stereo", "-c:a libopus", "-b:a 256k", "-application audio", "-f ogg /tmp/x.ogg"] {
            assert!(opus.contains(part), "{opus}");
        }
        let cd = copies.args(Kind::Cd { rate: 44_100 }, Path::new("/tmp/x.m4a")).join(" ");
        for part in ["osr=44100", "osf=s16", "dither_method=triangular_hp", "ochl=stereo", "-c:a flac", "-f mp4 -movflags +faststart /tmp/x.m4a"] {
            assert!(cd.contains(part), "{cd}");
        }
        assert!(!cd.contains("loudnorm") && !opus.contains("loudnorm"), "no loudness processing");
        let flac = copies.args(Kind::Flac, Path::new("/tmp/x.m4a")).join(" ");
        assert!(flac.contains("-c:a copy -strict -2 -f mp4 -movflags +faststart /tmp/x.m4a") && !flac.contains("-af"), "{flac}");
    }
}
