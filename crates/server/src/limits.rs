//! How often one user or session may do certain things, counted in memory (DM key backup
//! writes, refused ones, and key shares, routes::keys): enough for any real use, too few for a
//! flood. A restart forgets them.

use axum::http::HeaderMap;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The address a request comes from, for limits per address: the peer's, or, when the peer is a
/// proxy on this machine or its private network (Caddy in front of the server), the last address in
/// `X-Forwarded-For`, which that proxy wrote (it doesn't pass on what a client sent there).
pub fn client_address(headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    let forwarded = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .map(str::trim)
        .filter(|v| v.parse::<IpAddr>().is_ok());
    let behind_proxy = |ip: IpAddr| match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local(),
    };
    match (peer, forwarded) {
        (Some(peer), Some(client)) if behind_proxy(peer.ip()) => client.to_string(),
        (Some(peer), _) => peer.ip().to_string(),
        (None, Some(client)) => client.to_string(),
        (None, None) => "unknown".to_string(),
    }
}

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
    fn a_proxy_on_this_network_names_the_client_others_dont() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.7, 198.51.100.2".parse().unwrap());
        let proxy: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let lan_proxy: SocketAddr = "192.168.0.10:50000".parse().unwrap();
        let client: SocketAddr = "198.51.100.9:50000".parse().unwrap();
        assert_eq!(client_address(&headers, Some(proxy)), "198.51.100.2");
        assert_eq!(client_address(&headers, Some(lan_proxy)), "198.51.100.2");
        // A client on the internet can't name another address for itself.
        assert_eq!(client_address(&headers, Some(client)), "198.51.100.9");
        assert_eq!(client_address(&HeaderMap::new(), Some(proxy)), "127.0.0.1");
        headers.insert("x-forwarded-for", "not an address".parse().unwrap());
        assert_eq!(client_address(&headers, Some(proxy)), "127.0.0.1");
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
