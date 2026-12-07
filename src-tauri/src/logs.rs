//! The native side's log, for the Debug tab's "Copy logs": the last records the `log` crate
//! saw, warnings and errors from every crate (LiveKit and libwebrtc included) and Flux's own
//! info lines. Nothing else is kept, and nothing is written anywhere.
//!
//! The audio callbacks never log, and the capture and playout threads log once, as they start
//! (and the capture thread's speech detector once more if its inference ever fails). Logging
//! never blocks: a line that finds the buffer busy is dropped, and the work is one short
//! format and a push into a bounded buffer.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use log::{Level, LevelFilter, Metadata, Record};

/// Lines kept, oldest dropped first.
const CAP: usize = 500;

pub struct Ring(Mutex<VecDeque<String>>);

static RING: Ring = Ring(Mutex::new(VecDeque::new()));

/// Installs the ring as the process's logger (once; later calls change nothing).
pub fn install() {
    if log::set_logger(&RING).is_ok() {
        log::set_max_level(LevelFilter::Info);
    }
}

impl log::Log for Ring {
    fn enabled(&self, m: &Metadata) -> bool {
        m.level() <= Level::Warn || (m.level() == Level::Info && m.target().starts_with("flux"))
    }

    fn log(&self, r: &Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let line = format!("{} {} {}: {}", utc(now), r.level(), r.target(), r.args());
        if let Ok(mut lines) = self.0.try_lock() {
            if lines.len() == CAP {
                lines.pop_front();
            }
            lines.push_back(line);
        }
    }

    fn flush(&self) {}
}

/// The kept lines, oldest first.
#[tauri::command]
pub fn native_logs() -> Vec<String> {
    let lines = RING.0.lock().unwrap_or_else(|e| e.into_inner());
    lines.iter().cloned().collect()
}

/// A time since the Unix epoch as `2026-12-05T18:01:02.345Z`.
fn utc(since_epoch: Duration) -> String {
    let secs = since_epoch.as_secs();
    // Days since 1970 to a civil date (Howard Hinnant's algorithm).
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let s = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        s / 3600,
        s / 60 % 60,
        s % 60,
        since_epoch.subsec_millis()
    )
}

#[cfg(test)]
mod tests {
    use log::Log;

    use super::*;

    fn record(ring: &Ring, level: Level, target: &str, text: &str) {
        ring.log(
            &Record::builder()
                .level(level)
                .target(target)
                .args(format_args!("{text}"))
                .build(),
        );
    }

    fn lines(ring: &Ring) -> Vec<String> {
        ring.0.lock().unwrap().iter().cloned().collect()
    }

    #[test]
    fn keeps_warnings_from_every_crate_and_info_from_flux() {
        let ring = Ring(Mutex::new(VecDeque::new()));
        record(&ring, Level::Error, "libwebrtc", "a");
        record(&ring, Level::Warn, "livekit::room", "b");
        record(&ring, Level::Info, "flux_voice::client", "c");
        record(&ring, Level::Info, "livekit::room", "dropped");
        record(&ring, Level::Debug, "flux_voice::audio", "dropped");
        record(&ring, Level::Trace, "flux_stream", "dropped");
        let kept = lines(&ring);
        assert_eq!(kept.len(), 3, "{kept:?}");
        assert!(kept[0].ends_with("Z ERROR libwebrtc: a"), "{}", kept[0]);
        assert!(kept[1].ends_with("Z WARN livekit::room: b"));
        assert!(kept[2].ends_with("Z INFO flux_voice::client: c"));
    }

    #[test]
    fn keeps_only_the_last_lines() {
        let ring = Ring(Mutex::new(VecDeque::new()));
        for i in 0..CAP + 7 {
            record(&ring, Level::Warn, "flux", &format!("line {i}"));
        }
        let kept = lines(&ring);
        assert_eq!(kept.len(), CAP);
        assert!(kept[0].ends_with(": line 7"), "{}", kept[0]);
        assert!(kept[CAP - 1].ends_with(&format!(": line {}", CAP + 6)));
    }

    #[test]
    fn timestamps_are_utc_dates_and_times() {
        let at = |secs: u64, ms: u64| utc(Duration::from_millis(secs * 1000 + ms));
        assert_eq!(at(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(at(951_868_800 + 3_723, 45), "2000-03-01T01:02:03.045Z");
        assert_eq!(at(1_709_164_800 - 1, 999), "2024-02-28T23:59:59.999Z");
        assert_eq!(at(1_709_164_800, 0), "2024-02-29T00:00:00.000Z");
        assert_eq!(at(1_796_428_800 + 86_399, 0), "2026-12-05T23:59:59.000Z");
    }

    /// The installed logger and the command: a warning the voice engine itself logs (the noise
    /// model's weights are missing, so it cannot be built) comes back through `native_logs`.
    #[test]
    fn native_logs_returns_what_the_engine_logged() {
        install();
        let config = flux_voice::audio::AudioConfig {
            input_device: None,
            output_device: None,
            noise_model: flux_audio::NsModel::DpdfNet2,
            ns_options: flux_audio::NsOptions {
                models_dir: Some("/nonexistent-flux-models".into()),
            },
            echo_cancellation: true,
            auto_gain: true,
            vad: flux_audio::VadConfig::default(),
            voice_gating: false,
            mic_gain: 1.0,
            master_volume: 1.0,
        };
        assert!(flux_voice::audio::build_noise_model(&config).is_err());
        let logs = native_logs();
        assert!(
            logs.iter().any(|l| l
                .contains(" WARN flux_voice::audio: noise model dpdfnet2 could not be built:")
                && l.contains("/nonexistent-flux-models")),
            "{logs:?}"
        );
    }
}
