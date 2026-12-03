//! Encoder statistics as the contract defines them (`EncoderStats`): running counts plus the
//! mean and worst encode time over the last second. Shared by the Media Foundation and NVENC
//! encoders; platform-free so `tests/windows_pure.rs` tests it on any host.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::EncoderStats;

const WINDOW: Duration = Duration::from_secs(1);

#[derive(Debug, Default)]
pub(crate) struct StatsWindow {
    totals: EncoderStats,
    /// (when the frame came out, microseconds it spent in the encoder), oldest first.
    recent: VecDeque<(Instant, u32)>,
}

impl StatsWindow {
    pub(crate) fn frame_in(&mut self) {
        self.totals.frames_in += 1;
    }

    pub(crate) fn frame_out(&mut self, at: Instant, encode_us: u32, keyframe: bool) {
        self.totals.frames_out += 1;
        if keyframe {
            self.totals.keyframes += 1;
        }
        self.recent.push_back((at, encode_us));
        self.prune(at);
    }

    pub(crate) fn dropped(&mut self, frames: u64) {
        self.totals.frames_dropped += frames;
    }

    pub(crate) fn snapshot(&self, now: Instant) -> EncoderStats {
        let mut stats = self.totals.clone();
        let mut sum = 0u64;
        let mut count = 0u64;
        let mut max = 0u32;
        for &(at, us) in &self.recent {
            if now.saturating_duration_since(at) <= WINDOW {
                sum += u64::from(us);
                count += 1;
                max = max.max(us);
            }
        }
        stats.encode_us_mean = if count == 0 { 0 } else { (sum / count) as u32 };
        stats.encode_us_max = max;
        stats
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&(at, _)) = self.recent.front() {
            if now.saturating_duration_since(at) > WINDOW {
                self.recent.pop_front();
            } else {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mean_and_max_cover_only_the_last_second() {
        let t0 = Instant::now();
        let mut s = StatsWindow::default();
        for _ in 0..3 {
            s.frame_in();
        }
        s.frame_out(t0, 9_000, true);
        s.frame_out(t0 + Duration::from_millis(1_200), 2_000, false);
        s.frame_out(t0 + Duration::from_millis(1_300), 4_000, false);
        s.dropped(1);

        let snap = s.snapshot(t0 + Duration::from_millis(1_400));
        assert_eq!(snap.frames_in, 3);
        assert_eq!(snap.frames_out, 3);
        assert_eq!(snap.frames_dropped, 1);
        assert_eq!(snap.keyframes, 1);
        // The 9 ms keyframe fell out of the window.
        assert_eq!(snap.encode_us_mean, 3_000);
        assert_eq!(snap.encode_us_max, 4_000);

        let idle = s.snapshot(t0 + Duration::from_secs(10));
        assert_eq!((idle.encode_us_mean, idle.encode_us_max), (0, 0));
        assert_eq!(idle.frames_out, 3);
    }
}
