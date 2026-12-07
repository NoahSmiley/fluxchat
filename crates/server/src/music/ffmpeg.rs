//! ffmpeg, which makes the copies of library tracks (crate::music::copies) and measures how loud
//! YouTube audio is. `FFMPEG` names the binary; `ffmpeg` on PATH otherwise.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::process::Command;

/// The loudness every track is brought to, in LUFS: Jellyfin's target for the normalization gain
/// it computes for the library, used for YouTube audio too.
pub const TARGET_LUFS: f32 = -18.0;
const MEASURE_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Ffmpeg {
    pub binary: PathBuf,
    /// Not known to be missing: copies are made until a check finds no ffmpeg.
    available: AtomicBool,
    /// Built with soxr, the resampler used when it is there.
    soxr: AtomicBool,
}

impl Ffmpeg {
    pub fn new(binary: PathBuf) -> Self {
        Self {
            binary,
            available: AtomicBool::new(true),
            soxr: AtomicBool::new(false),
        }
    }

    /// Finds out whether ffmpeg runs, and whether it has soxr. Logs what it found.
    pub async fn check(&self) {
        let version = Command::new(&self.binary).args(["-hide_banner", "-version"]).output().await;
        let Some(version) = version.ok().filter(|o| o.status.success()) else {
            self.available.store(false, Ordering::Relaxed);
            tracing::warn!("No ffmpeg ({}): library tracks play as their original files, to everyone", self.binary.display());
            return;
        };
        let line = String::from_utf8_lossy(&version.stdout).lines().next().unwrap_or("").to_string();
        let soxr = String::from_utf8_lossy(&version.stdout).contains("--enable-libsoxr");
        self.soxr.store(soxr, Ordering::Relaxed);
        tracing::info!("{line}{}", if soxr { ", resampling with soxr" } else { ", resampling with its own resampler" });
    }

    pub fn available(&self) -> bool {
        self.available.load(Ordering::Relaxed)
    }

    /// The resampler for `aresample`: soxr at its highest precision where ffmpeg has it, else
    /// ffmpeg's own with a long filter, close to it.
    pub fn resampler(&self) -> &'static str {
        if self.soxr.load(Ordering::Relaxed) {
            "resampler=soxr:precision=28"
        } else {
            "resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97"
        }
    }

    /// A file's integrated loudness (EBU R128), in LUFS.
    pub async fn loudness(&self, path: &Path) -> Option<f32> {
        if !self.available() {
            return None;
        }
        let run = Command::new(&self.binary)
            .args(["-hide_banner", "-nostats", "-nostdin", "-i"])
            .arg(path)
            .args(["-map", "0:a:0", "-af", "ebur128=framelog=quiet", "-f", "null", "-"])
            .kill_on_drop(true)
            .output();
        let output = tokio::time::timeout(MEASURE_TIMEOUT, run).await.ok()?.ok()?;
        integrated_loudness(&String::from_utf8_lossy(&output.stderr))
    }
}

/// The "I:" figure of ebur128's summary, which comes last.
pub fn integrated_loudness(log: &str) -> Option<f32> {
    let summary = &log[log.rfind("Integrated loudness")?..];
    let line = summary.lines().find(|l| l.trim_start().starts_with("I:"))?;
    let value: f32 = line.trim_start().trim_start_matches("I:").split_whitespace().next()?.parse().ok()?;
    value.is_finite().then_some(value).filter(|v| *v > -70.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integrated_loudness_is_read_from_the_summary() {
        let log = "[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:          -9.3 LUFS\n    Threshold:  -19.5 LUFS\n\n  Loudness range:\n    LRA:         6.1 LU\n";
        assert_eq!(integrated_loudness(log), Some(-9.3));
        // Silence measures as -70 LUFS: nothing to bring up.
        assert_eq!(integrated_loudness("Integrated loudness:\n    I:         -70.0 LUFS\n"), None);
        assert_eq!(integrated_loudness("no summary"), None);
    }
}
