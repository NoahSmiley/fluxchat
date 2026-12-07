//! How often one user may do certain things, counted in memory (DM key backup writes and key
//! shares, routes::keys): enough for any real use, too few for a flood. A restart forgets them.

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
        let now = Instant::now();
        let mut counts = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if counts.len() > MAX_TRACKED {
            counts.retain(|_, times| times.last().is_some_and(|t| now.duration_since(*t) < window));
        }
        let times = counts.entry(key.to_string()).or_default();
        times.retain(|t| now.duration_since(*t) < window);
        if times.len() >= max {
            return false;
        }
        times.push(now);
        true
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
}
