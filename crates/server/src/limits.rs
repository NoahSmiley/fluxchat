//! How often one user or session may do certain things, counted in memory (DM key backup
//! writes, refused ones, and key shares, routes::keys): enough for any real use, too few for a
//! flood. A restart forgets them.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Most keys tracked before old ones are dropped.
const MAX_TRACKED: usize = 10_000;

#[derive(Default)]
pub struct Limits(Mutex<HashMap<String, Vec<Instant>>>);

impl Limits {
    /// Whether one more is allowed for `key` (at most `max` in any `window`); if so, it counts.
    pub fn allow(&self, key: &str, max: usize, window: Duration) -> bool {
        self.with(key, window, |times, now| {
            if times.len() >= max {
                return false;
            }
            times.push(now);
            true
        })
    }

    /// Whether `key` already has `max` in the last `window`. Counts nothing.
    pub fn reached(&self, key: &str, max: usize, window: Duration) -> bool {
        self.with(key, window, |times, _| times.len() >= max)
    }

    /// Counts one for `key`, whatever the count; it is forgotten after `window`.
    pub fn count(&self, key: &str, window: Duration) {
        self.with(key, window, |times, now| times.push(now));
    }

    /// `run` on `key`'s times within `window`, under the lock.
    fn with<T>(&self, key: &str, window: Duration, run: impl FnOnce(&mut Vec<Instant>, Instant) -> T) -> T {
        let now = Instant::now();
        let mut counts = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if counts.len() > MAX_TRACKED {
            counts.retain(|_, times| times.last().is_some_and(|t| now.duration_since(*t) < window));
        }
        let times = counts.entry(key.to_string()).or_default();
        times.retain(|t| now.duration_since(*t) < window);
        run(times, now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_up_to_the_most_in_a_window_per_key() {
        let limits = Limits::default();
        let minute = Duration::from_secs(60);
        assert!((0..3).all(|_| limits.allow("a", 3, minute)));
        assert!(!limits.allow("a", 3, minute));
        assert!(limits.allow("b", 3, minute));
        assert!(limits.allow("a", 3, Duration::ZERO));
    }

    #[test]
    fn counting_has_no_cap_and_checking_counts_nothing() {
        let limits = Limits::default();
        let minute = Duration::from_secs(60);
        for _ in 0..5 {
            limits.count("a", minute);
        }
        assert!(limits.reached("a", 5, minute));
        assert!(!limits.reached("a", 6, minute));
        assert!(!limits.reached("b", 1, minute));
        assert!(!limits.reached("b", 1, minute), "checking counted one");
        assert!(!limits.reached("a", 1, Duration::ZERO));
    }
}
