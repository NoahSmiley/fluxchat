//! How often one user or session may do certain things, counted in memory (DM key backup
//! writes, refused ones, and key shares, routes::keys): enough for any real use, too few for a
//! flood. A restart forgets them.

use axum::http::HeaderMap;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The address a request comes from, for limits per address: the peer's, or, when the peer is a
/// proxy on this machine (Caddy in front of the server) or one of `proxies` (TRUSTED_PROXIES), the
/// last address in `X-Forwarded-For`, which that proxy wrote (it doesn't pass on what a client sent
/// there). Another host on the network that reaches the server directly is a client like any
/// other: what it puts there isn't taken. Addresses are taken in one form (an IPv4 address the
/// server sees as IPv6 when it listens on `::` is the IPv4 one), so neither the proxy nor a client
/// counts as two, or all clients as the proxy.
pub fn client_address(headers: &HeaderMap, peer: Option<SocketAddr>, proxies: &[IpAddr]) -> String {
    let forwarded = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .and_then(|v| v.trim().parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical());
    let peer = peer.map(|p| p.ip().to_canonical());
    let trusted = |ip: IpAddr| ip.is_loopback() || proxies.iter().any(|p| p.to_canonical() == ip);
    // Once: the address a proxy in front of this server reaches it from, as the server sees it.
    // That is what TRUSTED_PROXIES needs (unless it is this machine), whatever Docker sits between.
    if forwarded.is_some() && !FIRST_FORWARDED.swap(true, Ordering::Relaxed) {
        let peer_text = peer.map_or_else(|| "unknown".to_string(), |p| p.to_string());
        let taken = peer.is_some_and(trusted);
        tracing::info!(
            "First request with X-Forwarded-For came from {peer_text}: {} (TRUSTED_PROXIES: {proxies:?})",
            if taken { "trusted, its X-Forwarded-For names the client" } else { "not trusted, counted as the client itself" }
        );
    }
    match (peer, forwarded) {
        (Some(peer), Some(client)) if trusted(peer) => client.to_string(),
        (Some(peer), _) => peer.to_string(),
        (None, Some(client)) => client.to_string(),
        (None, None) => "unknown".to_string(),
    }
}

/// Whether the first request with X-Forwarded-For was logged (client_address).
static FIRST_FORWARDED: AtomicBool = AtomicBool::new(false);

/// What a limit per address counts `address` (client_address's) as: an IPv4 address as it is, an
/// IPv6 one by its /64, which one home or one server is usually handed whole, so walking through
/// its addresses doesn't get anyone more tries. (An IPv4 address seen as IPv6 is already IPv4.)
pub fn address_bucket(address: &str) -> String {
    match address.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(IpAddr::V6(ip)) => {
            let s = ip.segments();
            format!("{}/64", Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
        }
        Ok(ip) => ip.to_string(),
        Err(_) => address.to_string(),
    }
}

/// Most keys tracked before old ones are dropped.
const MAX_TRACKED: usize = 10_000;

/// Each key's times, and the window they count in: the longest it was asked about with, so the
/// pruning past MAX_TRACKED keeps a key as long as its own window says, whoever's call prunes.
#[derive(Default)]
pub struct Limits(Mutex<HashMap<String, (Duration, Vec<Instant>)>>);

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
        self.with_at(Instant::now(), key, window, run)
    }

    /// `with`, as of `now`. Past MAX_TRACKED keys, it drops each key with nothing left in its own
    /// window first.
    fn with_at<T>(&self, now: Instant, key: &str, window: Duration, run: impl FnOnce(&mut Vec<Instant>, Instant) -> T) -> T {
        let mut counts = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if counts.len() > MAX_TRACKED {
            counts.retain(|_, (kept_for, times)| times.last().is_some_and(|t| now.duration_since(*t) < *kept_for));
        }
        let (kept_for, times) = counts.entry(key.to_string()).or_insert((window, Vec::new()));
        *kept_for = (*kept_for).max(window);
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
    fn a_proxy_on_this_machine_or_named_names_the_client_others_dont() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.7, 198.51.100.2".parse().unwrap());
        let proxy: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        // The proxy on this machine as a server listening on `::` sees it.
        let mapped_proxy: SocketAddr = "[::ffff:127.0.0.1]:50000".parse().unwrap();
        let lan_proxy: SocketAddr = "192.168.0.10:50000".parse().unwrap();
        let client: SocketAddr = "198.51.100.9:50000".parse().unwrap();
        assert_eq!(client_address(&headers, Some(proxy), &[]), "198.51.100.2");
        assert_eq!(client_address(&headers, Some(mapped_proxy), &[]), "198.51.100.2");
        // A host on the network is a proxy only if named: else it is a client, like any other.
        assert_eq!(client_address(&headers, Some(lan_proxy), &[]), "192.168.0.10");
        assert_eq!(client_address(&headers, Some(lan_proxy), &["192.168.0.10".parse().unwrap()]), "198.51.100.2");
        // A client on the internet can't name another address for itself.
        assert_eq!(client_address(&headers, Some(client), &[]), "198.51.100.9");
        assert_eq!(client_address(&HeaderMap::new(), Some(proxy), &[]), "127.0.0.1");
        // One client is one address, however the server sees it.
        let mapped_client: SocketAddr = "[::ffff:198.51.100.9]:50000".parse().unwrap();
        assert_eq!(client_address(&HeaderMap::new(), Some(mapped_client), &[]), "198.51.100.9");
        headers.insert("x-forwarded-for", "not an address".parse().unwrap());
        assert_eq!(client_address(&headers, Some(proxy), &[]), "127.0.0.1");
    }

    #[test]
    fn an_ipv6_address_counts_by_its_64_and_an_ipv4_one_as_it_is() {
        assert_eq!(address_bucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
        assert_eq!(address_bucket("2001:db8:1:2::1"), address_bucket("2001:db8:1:2:ffff::9"));
        assert_ne!(address_bucket("2001:db8:1:2::1"), address_bucket("2001:db8:1:3::1"));
        assert_eq!(address_bucket("198.51.100.7"), "198.51.100.7");
        assert_eq!(address_bucket("::ffff:198.51.100.7"), "198.51.100.7");
        assert_eq!(address_bucket("unknown"), "unknown");
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "::ffff:198.51.100.7".parse().unwrap());
        assert_eq!(address_bucket(&client_address(&headers, None, &[])), "198.51.100.7");
    }

    /// A 15-minute count isn't dropped when a route counting by the minute prunes: each key is
    /// kept by its own window.
    #[test]
    fn pruning_keeps_each_key_by_its_own_window() {
        let limits = Limits::default();
        let (minute, quarter) = (Duration::from_secs(60), Duration::from_secs(15 * 60));
        let start = Instant::now();
        limits.with_at(start, "sign-ins", quarter, |times, now| times.push(now));
        for i in 0..=MAX_TRACKED {
            limits.with_at(start, &format!("starts-{i}"), minute, |times, now| times.push(now));
        }
        // Two minutes on, a by-the-minute route prunes: its own keys go, the 15-minute one stays.
        let later = start + Duration::from_secs(120);
        limits.with_at(later, "starts-new", minute, |times, now| times.push(now));
        let kept = limits.0.lock().unwrap().len();
        assert_eq!(kept, 2, "the minute keys should have gone, and only those");
        assert_eq!(limits.with_at(later, "sign-ins", quarter, |times, _| times.len()), 1);
        // And a key goes once its own window is over.
        let much_later = start + quarter + Duration::from_secs(1);
        for i in 0..=MAX_TRACKED {
            limits.with_at(much_later, &format!("again-{i}"), minute, |times, now| times.push(now));
        }
        limits.with_at(much_later, "prune", minute, |times, now| times.push(now));
        assert!(!limits.0.lock().unwrap().contains_key("sign-ins"));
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
