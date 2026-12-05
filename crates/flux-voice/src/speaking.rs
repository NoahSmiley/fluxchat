//! Speaking indicators. Remote voices are judged by the level of the decoded
//! audio (the sender's noise model has already removed the noise floor, so
//! a level threshold is reliable); the local user by the engine's speech
//! detector, and only while the microphone is actually transmitting.

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

/// A remote participant starts speaking above this level...
const START_DBFS: f32 = -42.0;
/// ...and stops below this one (after the hold).
const STOP_DBFS: f32 = -50.0;
const HOLD: Duration = Duration::from_millis(300);

#[derive(Default)]
pub struct SpeakingTracker {
    remote: HashMap<String, (bool, Instant)>,
    speaking: BTreeSet<String>,
}

impl SpeakingTracker {
    /// Takes each remote participant's current level (dBFS) and whether the
    /// local user is speaking; returns the new set when it changed.
    pub fn update(
        &mut self,
        levels: &[(String, f32)],
        local: Option<(&str, bool)>,
        now: Instant,
    ) -> Option<Vec<String>> {
        let mut next = BTreeSet::new();
        for (id, db) in levels {
            let entry = self.remote.entry(id.clone()).or_insert((false, now - HOLD));
            let threshold = if entry.0 { STOP_DBFS } else { START_DBFS };
            if *db > threshold {
                *entry = (true, now);
            } else if entry.0 && now.duration_since(entry.1) > HOLD {
                entry.0 = false;
            }
            if entry.0 {
                next.insert(id.clone());
            }
        }
        self.remote
            .retain(|id, _| levels.iter().any(|(l, _)| l == id));
        if let Some((id, true)) = local {
            next.insert(id.to_string());
        }
        if next == self.speaking {
            return None;
        }
        self.speaking = next;
        Some(self.speaking.iter().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hysteresis_and_hold() {
        let mut t = SpeakingTracker::default();
        let t0 = Instant::now();
        let l = |db: f32| vec![("bob".to_string(), db)];
        assert_eq!(t.update(&l(-30.0), None, t0), Some(vec!["bob".into()]));
        // Between the thresholds, past the hold: still speaking, no change reported.
        assert_eq!(
            t.update(&l(-46.0), None, t0 + Duration::from_millis(400)),
            None
        );
        // Quiet, but within the hold.
        assert_eq!(
            t.update(&l(-70.0), None, t0 + Duration::from_millis(450)),
            None
        );
        assert_eq!(
            t.update(&l(-70.0), None, t0 + Duration::from_millis(800)),
            Some(vec![])
        );
        // Below the start threshold does not start.
        assert_eq!(
            t.update(&l(-45.0), None, t0 + Duration::from_millis(900)),
            None
        );
    }

    #[test]
    fn local_user_follows_the_detector() {
        let mut t = SpeakingTracker::default();
        let now = Instant::now();
        assert_eq!(
            t.update(&[], Some(("me", true)), now),
            Some(vec!["me".into()])
        );
        assert_eq!(t.update(&[], Some(("me", false)), now), Some(vec![]));
    }
}
