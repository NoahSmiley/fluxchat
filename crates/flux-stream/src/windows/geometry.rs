//! Sizes and placement for scaling on the GPU, the capture interval asked of the system, and the
//! capture thread's pacing. Platform-free so `tests/windows_pure.rs` tests it on any host.

use std::time::Duration;

/// The stream size for a source of `native` pixels: scaled down (never up) to fit inside `max`,
/// aspect ratio kept, both sides even (NV12 and every hardware encoder need even sizes).
pub(crate) fn output_size(native: (u32, u32), max: Option<(u32, u32)>) -> (u32, u32) {
    let (w, h) = (native.0.max(2), native.1.max(2));
    let (w, h) = match max {
        Some((mw, mh)) if mw > 0 && mh > 0 && (w > mw || h > mh) => {
            // Scale by the tighter of the two limits, in integer arithmetic to stay exact.
            if u64::from(w) * u64::from(mh) >= u64::from(h) * u64::from(mw) {
                (mw, (u64::from(h) * u64::from(mw) / u64::from(w)) as u32)
            } else {
                ((u64::from(w) * u64::from(mh) / u64::from(h)) as u32, mh)
            }
        }
        _ => (w, h),
    };
    (even_size(w), even_size(h))
}

/// Where content of size `src` lands inside a `dst` frame: as large as fits with its aspect
/// ratio kept, centred, edges on even pixels (chroma sites). Returns (left, top, right, bottom).
pub(crate) fn fit(src: (u32, u32), dst: (u32, u32)) -> (u32, u32, u32, u32) {
    let (sw, sh) = (u64::from(src.0.max(1)), u64::from(src.1.max(1)));
    let (dw, dh) = (u64::from(dst.0), u64::from(dst.1));
    let (w, h) = if sw * dh >= sh * dw {
        (dw, sh * dw / sw)
    } else {
        (sw * dh / sh, dh)
    };
    let (w, h) = (
        even_size(w as u32).min(dst.0),
        even_size(h as u32).min(dst.1),
    );
    let left = ((dst.0 - w) / 2) & !1;
    let top = ((dst.1 - h) / 2) & !1;
    (left, top, left + w, top + h)
}

/// The minimum interval to ask Windows.Graphics.Capture for (always set: since Windows 11
/// 24H2 a session left at its default delivers at most about 60 frames a second, whatever the
/// display's rate).
///
/// The system can only hand out whole refreshes, and skips a refresh that comes even slightly
/// before the interval is up, so asking for exactly `1 / fps` gives the next whole number of
/// refreshes: 144 fps on a 240 Hz display came out as 120. Ask instead for the largest whole
/// number of refreshes that fits in one frame at `fps` (less a quarter refresh for jitter); the
/// capture thread's own pacing then picks frames on the `fps` schedule from those.
pub(crate) fn system_interval(fps: u32, refresh_hz: u32) -> Duration {
    let refresh = 1.0 / f64::from(refresh_hz.max(1));
    let frame = 1.0 / f64::from(fps.clamp(1, refresh_hz.max(1)));
    let whole = (frame / refresh + 0.01).floor().max(1.0);
    Duration::from_secs_f64(((whole - 0.25) * refresh).max(0.001))
}

/// Holds new frames to `fps` while the system delivers them faster (the capture thread's pacing
/// below the display's rate), without timed waits in the steady state.
///
/// A budget of time fills as time passes, up to one frame interval; each frame sent spends one
/// interval. A frame goes out as it comes once half an interval is in hand, so no more than `fps`
/// go out over any stretch, and frames that come a little early for an exact `1 / fps` schedule
/// (on whole refreshes, with jitter) still go as they come. A frame that comes too early is held
/// for [`Pacer::HOLD`] intervals: a newer frame in that time replaces it (the source is running
/// faster than `fps`, and that frame is the one too many), otherwise it goes when the time is up
/// (the last change before the screen went still, which must reach viewers). By then the budget
/// always allows it.
///
/// It replaced a fixed schedule with 1 ms of slack. Windows.Graphics.Capture hands out frames
/// on whole refreshes, and the schedule's phase was set by the first frame, late by its
/// converter's creation, so every later frame came a few ms early and waited for its slot on a
/// timed wait. Windows ends a timed wait on the process's timer tick: 15.6 ms unless the process
/// raises its timer resolution, which Flux never does (and Windows 11 may not grant to an app
/// whose window is behind a full-screen game). So frames left up to a tick late, at uneven
/// times, while their timestamps stayed even; a viewer rendering frames as they arrive (playout
/// delay 0) showed that as judder. Here a source already thinned to `fps` (the minimum interval
/// asked of the system) never waits, and one a little faster than `fps` loses a frame now and
/// then instead of delaying every frame after it.
#[derive(Debug)]
pub(crate) struct Pacer {
    interval_us: i64,
    /// The budget at `at_us` (negative when a frame went out early).
    budget_us: i64,
    at_us: Option<i64>,
}

impl Pacer {
    /// How long a frame that came too early is held for a newer one, in frame intervals: past
    /// the next frame of a source at `fps` with its jitter, so that frame replaces it.
    pub(crate) const HOLD: (i64, i64) = (5, 4);

    pub(crate) fn new(fps: u32) -> Self {
        let interval_us = 1_000_000 / i64::from(fps.max(1));
        Self {
            interval_us,
            budget_us: interval_us,
            at_us: None,
        }
    }

    fn budget_at(&self, now_us: i64) -> i64 {
        let elapsed = self.at_us.map_or(0, |at| (now_us - at).max(0));
        (self.budget_us + elapsed).min(self.interval_us)
    }

    /// Whether a frame that comes at `now_us` may go out at once.
    pub(crate) fn ready(&self, now_us: i64) -> bool {
        self.budget_at(now_us) * 2 >= self.interval_us
    }

    /// When a frame held at `arrived_us` (not [`Self::ready`] then) goes out if no newer frame
    /// replaces it first.
    pub(crate) fn held_until(&self, arrived_us: i64) -> i64 {
        arrived_us + self.interval_us * Self::HOLD.0 / Self::HOLD.1
    }

    /// A frame went out at `now_us`.
    pub(crate) fn sent(&mut self, now_us: i64) {
        self.budget_us = self.budget_at(now_us) - self.interval_us;
        self.at_us = Some(now_us);
    }
}

/// Rounded down to even, at least 2.
fn even_size(v: u32) -> u32 {
    (v & !1).max(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_size_fits_and_stays_even() {
        assert_eq!(output_size((3840, 2160), None), (3840, 2160));
        assert_eq!(output_size((3840, 2160), Some((1920, 1080))), (1920, 1080));
        assert_eq!(output_size((2560, 1600), Some((1920, 1080))), (1728, 1080));
        assert_eq!(output_size((1280, 720), Some((1920, 1080))), (1280, 720));
        // A window of odd size.
        assert_eq!(output_size((1001, 777), None), (1000, 776));
        assert_eq!(output_size((5120, 1440), Some((2560, 1440))), (2560, 720));
    }

    #[test]
    fn system_interval_is_whole_refreshes() {
        let ms = |fps, hz| (system_interval(fps, hz).as_secs_f64() * 1e4).round() / 10.0;
        // The full rate, and a rate that is not a divisor of the refresh: every refresh.
        assert_eq!(ms(240, 240), 3.1);
        assert_eq!(ms(144, 240), 3.1);
        assert_eq!(ms(144, 165), 4.5);
        // Divisors: that many refreshes, with jitter room.
        assert_eq!(ms(120, 240), 7.3);
        assert_eq!(ms(60, 240), 15.6);
        assert_eq!(ms(60, 60), 12.5);
        // Never above the display's rate, never zero.
        assert_eq!(ms(500, 240), 3.1);
        assert!(system_interval(1, 0) > Duration::ZERO);
    }

    /// Sends `arrivals` (µs) through a pacer the way the capture thread does: a frame that may go
    /// out goes as it comes; one that may not is held until `held_until` (a timed wait, here
    /// exact) unless a newer one replaces it first. Returns (send times, frames held, frames
    /// replaced).
    fn pace(fps: u32, arrivals: &[i64]) -> (Vec<i64>, usize, usize) {
        let mut pacer = Pacer::new(fps);
        let (mut sent, mut held, mut replaced) = (Vec::new(), 0, 0);
        let mut pending: Option<i64> = None;
        for &at in arrivals {
            if let Some(p) = pending.take() {
                let until = pacer.held_until(p);
                if until <= at {
                    assert!(
                        pacer.ready(until),
                        "a held frame's time came without the budget"
                    );
                    pacer.sent(until);
                    sent.push(until);
                } else {
                    replaced += 1;
                }
            }
            if pacer.ready(at) {
                pacer.sent(at);
                sent.push(at);
            } else {
                held += 1;
                pending = Some(at);
            }
        }
        (sent, held, replaced)
    }

    /// Frames the system already thins to the frame rate (60 fps from a 240 Hz display: every
    /// fourth refresh) go out as they come, whatever their phase and jitter: no timed wait,
    /// whose end Windows rounds to its 15.6 ms timer tick.
    #[test]
    fn pacer_sends_frames_already_at_the_rate_as_they_come() {
        let mut seed = 7u64;
        let mut jitter = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            ((seed >> 33) % 6001) as i64 - 3000
        };
        // Starting 3 ms into the schedule (the first frame's converter), ±3 ms of jitter.
        let arrivals: Vec<i64> = (0..600).map(|k| 3_000 + k * 16_667 + jitter()).collect();
        let (sent, waited, replaced) = pace(60, &arrivals);
        assert_eq!((sent.len(), waited, replaced), (600, 0, 0));
        assert_eq!(sent, arrivals);
        // A 240.5 Hz display (four refreshes 16.63 ms apart, 60.1 fps): the frame too many, one in
        // about 245, is left out; every other frame goes as it comes, none delayed.
        let fast: Vec<i64> = (0..1_200).map(|k| k * 16_632).collect();
        let (sent, held, replaced) = pace(60, &fast);
        assert!((3..=6).contains(&held), "{held} of 1200 held");
        assert_eq!(replaced, held);
        assert!(sent.iter().all(|t| fast.contains(t)));
    }

    #[test]
    fn pacer_holds_a_faster_source_to_the_rate_evenly() {
        // Every refresh of a 240 Hz display: every fourth goes, evenly.
        let refreshes: Vec<i64> = (0..2_400).map(|k| k * 1_000_000 / 240).collect();
        let (sent, _, _) = pace(60, &refreshes);
        assert!((599..=601).contains(&sent.len()), "{}", sent.len());
        let gaps: Vec<i64> = sent.windows(2).skip(2).map(|w| w[1] - w[0]).collect();
        assert!(
            gaps.iter().all(|g| (16_666..=16_667).contains(g)),
            "{gaps:?}"
        );
        // Never more than the rate in any second, from a source of a frame every millisecond.
        let flood: Vec<i64> = (0..5_000).map(|k| k * 1_000).collect();
        let (sent, _, _) = pace(60, &flood);
        for (i, &t) in sent.iter().enumerate() {
            let in_second = sent[i..].iter().take_while(|&&u| u < t + 1_000_000).count();
            assert!(in_second <= 61, "{in_second} frames in the second from {t}");
        }
    }

    #[test]
    fn pacer_sends_at_once_after_a_still_spell_without_a_burst() {
        let mut pacer = Pacer::new(60);
        assert!(pacer.ready(0));
        pacer.sent(0);
        // Ten seconds of a still screen: the next change goes out at once...
        assert!(pacer.ready(10_000_000));
        pacer.sent(10_000_000);
        // ...but the budget never banked more than a frame: one right after it is held, and goes
        // a little over a frame later if nothing newer comes (the last change on a still screen).
        assert!(!pacer.ready(10_001_000));
        assert!(pacer.ready(10_008_333));
        let until = pacer.held_until(10_001_000);
        assert_eq!(until, 10_001_000 + 20_832);
        assert!(pacer.ready(until));
        // A frame from a source at the rate is never held, so never waits on a timer.
        let (_, held, _) = pace(60, &[0, 16_666, 33_333, 50_000, 66_666]);
        assert_eq!(held, 0);
    }

    #[test]
    fn fit_letterboxes_and_pillarboxes() {
        assert_eq!(fit((1920, 1080), (1920, 1080)), (0, 0, 1920, 1080));
        assert_eq!(fit((960, 540), (1920, 1080)), (0, 0, 1920, 1080));
        // Taller content: bars left and right.
        assert_eq!(fit((1000, 1000), (1920, 1080)), (420, 0, 1500, 1080));
        // Wider content: bars top and bottom.
        assert_eq!(fit((3000, 1000), (1920, 1080)), (0, 220, 1920, 860));
    }
}
