//! ffmpeg, which makes the copies of library tracks (crate::music::copies) and measures how loud
//! every track is (crate::music::loudness). `FFMPEG` names the binary; `ffmpeg` on PATH otherwise.

use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const MEASURE_TIMEOUT: Duration = Duration::from_secs(120);
/// The EBU R128 meter with its true-peak meter on. Its line for every frame goes out at the
/// verbose level, under the summary's: `framelog=quiet` came after ffmpeg 5.1, the Docker image's,
/// which refused it, failed the filter and still printed a summary of nothing, 0 LUFS (every
/// YouTube track played 18 dB down until 2026-12-12).
const EBUR128: &str = "ebur128=peak=true:framelog=verbose";

/// How loud a track is, as EBU R128 measures it (ReplayGain 2 and Spotify measure the same way):
/// its integrated loudness over the whole track, and its true peak, the highest its waveform
/// reaches between samples once reconstructed (ffmpeg oversamples to find it).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Measured {
    /// LUFS.
    pub integrated: f32,
    /// dBTP.
    pub true_peak: f32,
}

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

    /// How loud a file on disk is; None when it can't be measured (no ffmpeg, no audio, silence).
    pub async fn measure_file(&self, path: &Path) -> Option<Measured> {
        self.measure(path.as_os_str().to_owned(), None).await
    }

    /// How loud the file in `body` is (a library original as Jellyfin sends it).
    pub async fn measure_stream(&self, body: reqwest::Response) -> Option<Measured> {
        self.measure("pipe:0".into(), Some(body)).await
    }

    async fn measure(&self, input: std::ffi::OsString, body: Option<reqwest::Response>) -> Option<Measured> {
        if !self.available() {
            return None;
        }
        let mut command = Command::new(&self.binary);
        command.args(["-hide_banner", "-nostats", "-i"]).arg(input);
        command.args(["-map", "0:a:0", "-af", EBUR128, "-f", "null", "-"]);
        let run = run_fed(command, body);
        let (status, log) = tokio::time::timeout(MEASURE_TIMEOUT, run).await.ok()?.ok()?;
        // A failed run can still print a summary, of nothing: it is never taken.
        status.success().then(|| summary(&String::from_utf8_lossy(&log))).flatten()
    }
}

/// Runs `command` with `body` on its standard input as it arrives (none: nothing on it), and
/// returns how it exited and what it wrote to standard error. Fails when it can't start, or when
/// `body` broke off (ffmpeg may stop reading early on an error of its own: that is its exit).
pub async fn run_fed(mut command: Command, body: Option<reqwest::Response>) -> Result<(ExitStatus, Vec<u8>), String> {
    let mut child = command
        .stdin(if body.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("ffmpeg not available: {e}"))?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    let errors = tokio::spawn(async move {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text).await;
        text
    });
    let mut fed = Ok(());
    if let Some(body) = body {
        let mut stdin = child.stdin.take().ok_or("no stdin")?;
        let mut body = body.bytes_stream();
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
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let errors = errors.await.unwrap_or_default();
    fed.map(|()| (status, errors))
}

/// The integrated loudness and true peak of ebur128's summary, which comes last: None without
/// either, or for silence (-70 LUFS, a peak of -inf).
pub fn summary(log: &str) -> Option<Measured> {
    let summary = &log[log.rfind("Summary:")?..];
    let figure = |section: &str, label: &str| -> Option<f32> {
        let rest = &summary[summary.find(section)?..];
        let line = rest.lines().find(|l| l.trim_start().starts_with(label))?;
        let value: f32 = line.trim_start().trim_start_matches(label).split_whitespace().next()?.parse().ok()?;
        value.is_finite().then_some(value)
    };
    let integrated = figure("Integrated loudness", "I:").filter(|v| *v > -70.0)?;
    let true_peak = figure("True peak", "Peak:")?;
    Some(Measured { integrated, true_peak })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUMMARY: &str = "[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:          -7.8 LUFS\n    Threshold: -17.8 LUFS\n\n  Loudness range:\n    LRA:         4.4 LU\n    Threshold: -27.8 LUFS\n    LRA low:   -10.6 LUFS\n    LRA high:   -6.2 LUFS\n\n  True peak:\n    Peak:        2.2 dBFS\n";

    #[test]
    fn the_summary_gives_integrated_loudness_and_true_peak() {
        // ffmpeg 5.1's words, from a YouTube video on the production server.
        assert_eq!(summary(SUMMARY), Some(Measured { integrated: -7.8, true_peak: 2.2 }));
        assert_eq!(summary(&format!("Input #0, ogg ...\n{SUMMARY}")), Some(Measured { integrated: -7.8, true_peak: 2.2 }));
        assert_eq!(summary("no summary"), None);
        // Silence: nothing to bring up.
        assert_eq!(summary("Summary:\n  Integrated loudness:\n    I:         -70.0 LUFS\n  True peak:\n    Peak:       -inf dBFS\n"), None);
        // Without the true-peak meter, no peak to keep under the ceiling.
        assert_eq!(summary("Summary:\n  Integrated loudness:\n    I:         -9.0 LUFS\n"), None);
    }

    /// An ffmpeg that prints `log` and exits with `code`, as the one on PATH would: a shell script.
    #[cfg(unix)]
    fn fake(log: &str, code: i32) -> (Ffmpeg, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("flux-ffmpeg-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("log"), log).unwrap();
        let script = format!("#!/bin/sh\necho \"$@\" > \"{0}/args\"\ncat \"{0}/log\" >&2\nexit {code}\n", dir.display());
        let binary = dir.join("ffmpeg");
        std::fs::write(&binary, script).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        (Ffmpeg::new(binary), dir)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_run_that_failed_is_never_taken_for_a_measurement() {
        // ffmpeg 5.1 refusing `framelog=quiet`: the filter failed, its summary said 0 LUFS.
        let refused = "Unable to parse option value \"quiet\"\nSummary:\n\n  Integrated loudness:\n    I:           0.0 LUFS\n  True peak:\n    Peak:        0.0 dBFS\nConversion failed!\n";
        let (ffmpeg, dir) = fake(refused, 1);
        assert_eq!(ffmpeg.measure_file(Path::new("/music/a.webm")).await, None);
        let (ffmpeg, dir2) = fake(SUMMARY, 0);
        assert_eq!(ffmpeg.measure_file(Path::new("/music/a.webm")).await, Some(Measured { integrated: -7.8, true_peak: 2.2 }));
        let args = std::fs::read_to_string(dir2.join("args")).unwrap();
        assert!(args.contains("-i /music/a.webm -map 0:a:0 -af ebur128=peak=true:framelog=verbose -f null -"), "{args}");
        for dir in [dir, dir2] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}
