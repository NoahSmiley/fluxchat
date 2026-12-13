//! The capture side's frame pacing below the display's rate, shared by both backends: the system
//! is asked for every change on screen (up to the display's refresh), and this picks frames on
//! the stream's frame rate from them (docs/STREAMING.md, "Capture").
//!
//! Asking the system itself for the frame rate loses frames. ScreenCaptureKit and
//! Windows.Graphics.Capture both skip a change that comes even slightly before their minimum
//! interval is up, and never send it later: the next change goes out instead, a refresh or more
//! after it. Content on its own clock (a game, a video, an animation) changes on the display's
//! refreshes with jitter, so changes come a refresh early often. Measured on a Mac (a 60 fps
//! pattern on a 120 Hz panel, the interval at 1/60 s): 57.4 frames a second of 60 captured.
//! Simulated on Windows (the interval at whole refreshes less a quarter, 15.6 ms for 60 fps on
//! 240 Hz): a game at 144 fps gave 48, at 100 fps 50, at 60 fps with 1.5 ms of frame-time
//! jitter 56.6, and with G-SYNC worse still.

/// Holds new frames to `fps` while the system delivers them faster, without timed waits in the
/// steady state.
///
/// A budget of time fills as time passes, up to [`Pacer::CAP`] frame intervals; each frame sent
/// spends one interval. A frame goes out as it comes once half an interval is in hand, so no more
/// than `fps` go out over any stretch, and frames that come a little early for an exact `1 / fps`
/// schedule (on whole refreshes, with jitter) still go as they come. A frame that comes too early
/// is held for [`Pacer::HOLD`] intervals: a newer frame in that time replaces it (the source is
/// running faster than `fps`, and that frame is the one too many), otherwise it goes when the time
/// is up (the last change before the screen went still, which must reach viewers). By then the
/// budget always allows it.
///
/// The budget holds a quarter of a frame more than one interval. With exactly one, a frame held
/// and then replaced threw away the time it had waited: 72 frames a second (a 144 Hz display's
/// every other refresh) came out at 57.6 fps, 82.5 (165 Hz) at 55. With a quarter more, every
/// source of at least `fps` changes a second gives `fps`, and a burst after a still spell is two
/// frames at most a quarter interval apart.
///
/// It replaced a fixed schedule with 1 ms of slack. Windows.Graphics.Capture hands out frames
/// on whole refreshes, and the schedule's phase was set by the first frame, late by its
/// converter's creation, so every later frame came a few ms early and waited for its slot on a
/// timed wait. Windows ends a timed wait on the process's timer tick: 15.6 ms unless the process
/// raises its timer resolution, which Flux never does (and Windows 11 may not grant to an app
/// whose window is behind a full-screen game). So frames left up to a tick late, at uneven
/// times, while their timestamps stayed even; a viewer rendering frames as they arrive (playout
/// delay 0) showed that as judder. Here a source already at `fps` never waits, and one a little
/// faster than `fps` loses a frame now and then instead of delaying every frame after it.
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
    /// The most budget kept, in frame intervals (numerator, denominator).
    pub(crate) const CAP: (i64, i64) = (5, 4);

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
        (self.budget_us + elapsed).min(self.interval_us * Self::CAP.0 / Self::CAP.1)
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Sends `arrivals` (µs) through a pacer the way the capture threads do: a frame that may go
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

    fn lcg(seed: &mut u64) -> u64 {
        *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        *seed >> 33
    }

    /// Frames the system already thins to the frame rate (60 fps from a 240 Hz display: every
    /// fourth refresh) go out as they come, whatever their phase and jitter: no timed wait,
    /// whose end Windows rounds to its 15.6 ms timer tick.
    #[test]
    fn frames_already_at_the_rate_go_as_they_come() {
        let mut seed = 7u64;
        // Starting 3 ms into the schedule (the first frame's converter), ±3 ms of jitter.
        let arrivals: Vec<i64> = (0..600)
            .map(|k| 3_000 + k * 16_667 + (lcg(&mut seed) % 6001) as i64 - 3000)
            .collect();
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
    fn a_faster_source_is_held_to_the_rate_evenly() {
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

    /// Sources a little faster than the rate, on whole refreshes: every one gives the full rate.
    /// With the budget capped at one interval, 72 fps (a 144 Hz display's every other refresh)
    /// gave 57.6 and 82.5 fps (165 Hz) gave 55.
    #[test]
    fn a_source_a_little_faster_than_the_rate_gives_the_full_rate() {
        for (rate, expect) in [(72.0, 600), (82.5, 600), (90.0, 600), (120.0, 600)] {
            let arrivals: Vec<i64> = (0..(rate * 10.0) as i64)
                .map(|k| (k as f64 * 1e6 / rate) as i64)
                .collect();
            let (sent, _, _) = pace(60, &arrivals);
            assert!(
                (expect - 2..=expect + 1).contains(&sent.len()),
                "{rate} fps: {} in 10 s",
                sent.len()
            );
        }
        // 60 fps content on a 120 Hz panel, its changes landing a refresh early or late now and
        // then (what ScreenCaptureKit gave with its interval at 1/60 s: 57.4 of 60).
        let mut seed = 11u64;
        let refresh = 1_000_000.0 / 120.0;
        let arrivals: Vec<i64> = (0..600)
            .map(|k| {
                let t = k as f64 * 1e6 / 60.0 + (lcg(&mut seed) % 12_001) as f64 - 6_000.0;
                ((t / refresh).ceil() * refresh) as i64
            })
            .scan(i64::MIN, |last, t| {
                let t = t.max(*last + 1);
                *last = t;
                Some(t)
            })
            .collect();
        let (sent, _, _) = pace(60, &arrivals);
        assert!(sent.len() >= 597, "{} of 600", sent.len());
    }

    #[test]
    fn after_a_still_spell_a_change_goes_at_once_without_a_burst() {
        let mut pacer = Pacer::new(60);
        assert!(pacer.ready(0));
        pacer.sent(0);
        // Ten seconds of a still screen: the next change goes out at once...
        assert!(pacer.ready(10_000_000));
        pacer.sent(10_000_000);
        // ...but the budget never banked more than a frame and a quarter: one right after it is
        // held, and goes a little over a frame later if nothing newer comes (the last change on a
        // still screen).
        assert!(!pacer.ready(10_001_000));
        assert!(!pacer.ready(10_004_000));
        assert!(pacer.ready(10_004_200));
        let until = pacer.held_until(10_001_000);
        assert_eq!(until, 10_001_000 + 20_832);
        assert!(pacer.ready(until));
        // A frame from a source at the rate is never held, so never waits on a timer.
        let (_, held, _) = pace(60, &[0, 16_666, 33_333, 50_000, 66_666]);
        assert_eq!(held, 0);
    }
}
