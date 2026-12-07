//! Audio to listeners. A listener asks for a stream of the room's current or next entry and gets
//! a URL signed for them alone (`<audio>` can't send a session header, and no session token goes
//! into a URL), good for [`URL_LIFETIME_MS`]. Every request on it is checked again against the
//! room: only its voice participants, and only its current and next entries, the next one capped
//! at its first [`HEAD_SECONDS`] seconds until it is current. Bytes go out paced: the first
//! [`BURST_SECONDS`] seconds of audio at once, then [`PACE`] times the audio's own rate, so a track
//! start never takes the home upload for long. The room's music has an upload budget: lossless
//! while (lossless listeners + 1) x the track's bitrate fits it, Opus for the rest.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Bytes;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures::Stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::time::{Instant, Sleep};

pub const URL_LIFETIME_MS: i64 = 6 * 3600 * 1000;
/// A preload of the next entry gets this much of its start.
pub const HEAD_SECONDS: u64 = 15;
pub const BURST_SECONDS: u64 = 3;
/// The least a request gets at once: enough for a browser seeking in an Ogg file (which has no
/// index, so it bisects with a request a step) to find its place in 0.2 s rather than 2.5.
pub const BURST_FLOOR: u64 = 256 * 1024;
pub const PACE: f64 = 1.25;
/// The most bytes a paced body sends at once: about a tenth of a second of CD-quality FLAC.
const PIECE: usize = 16 * 1024;
/// The Opus a listener gets on a weak connection or past the budget.
pub const OPUS_BITRATE: u32 = 160_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    /// Opus 256 kbps: everyone's, unless they choose lossless.
    Opus,
    /// CD-quality FLAC: the original when it is one, else a copy made down to it.
    Lossless,
}

/// What a stream URL grants.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Grant {
    #[serde(rename = "c")]
    pub channel_id: String,
    #[serde(rename = "e")]
    pub entry_id: String,
    #[serde(rename = "u")]
    pub user_id: String,
    #[serde(rename = "q")]
    pub quality: Quality,
    /// Server ms after which the URL is dead.
    #[serde(rename = "x")]
    pub expires: i64,
}

/// HMAC-SHA256 (RFC 2104), on the server's own key.
fn hmac(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    block[..32].copy_from_slice(key);
    let (mut inner, mut outer) = (Sha256::new(), Sha256::new());
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

pub struct Signer {
    key: [u8; 32],
}

impl Signer {
    /// A key of the server's own, from its auth secret: stream URLs outlive a restart with the
    /// rest of the room's state, and nothing else can mint them.
    pub fn new(secret: &str) -> Self {
        Self {
            key: Sha256::new()
                .chain_update(b"flux music stream urls\0")
                .chain_update(secret.as_bytes())
                .finalize()
                .into(),
        }
    }

    pub fn sign(&self, grant: &Grant) -> String {
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(grant).unwrap_or_default());
        let mac = URL_SAFE_NO_PAD.encode(&hmac(&self.key, payload.as_bytes())[..20]);
        format!("{payload}.{mac}")
    }

    /// The grant a token carries, if this server signed it and it hasn't expired.
    pub fn verify(&self, token: &str, now: i64) -> Option<Grant> {
        let (payload, mac) = token.split_once('.')?;
        let given = URL_SAFE_NO_PAD.decode(mac).ok()?;
        let expected = &hmac(&self.key, payload.as_bytes())[..20];
        // Constant time: no early exit on the first differing byte.
        if given.len() != expected.len() || given.iter().zip(expected).fold(0, |acc, (a, b)| acc | (a ^ b)) != 0 {
            return None;
        }
        let grant: Grant = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
        (grant.expires > now).then_some(grant)
    }
}

/// Which listeners of each entry were given lossless.
pub struct Budget {
    kbps: u32,
    granted: Mutex<HashMap<String, HashSet<String>>>,
}

impl Budget {
    pub fn new(kbps: u32) -> Self {
        Self {
            kbps,
            granted: Mutex::default(),
        }
    }

    /// Whether `user` may have `entry_id` lossless at `bitrate` (bits per second): yes if they
    /// had it already, if one more lossless listener still fits the budget at the rate streams
    /// are sent at (PACE times theirs), or if their player can't play Opus (`must`).
    pub fn lossless(&self, entry_id: &str, user_id: &str, bitrate: u32, must: bool) -> bool {
        let mut granted = self.granted.lock().unwrap();
        let listeners = granted.entry(entry_id.to_string()).or_default();
        if listeners.contains(user_id) {
            return true;
        }
        let total = ((listeners.len() as u64 + 1) as f64 * f64::from(bitrate) * PACE) as u64;
        if must || total <= u64::from(self.kbps) * 1000 {
            listeners.insert(user_id.to_string());
            true
        } else {
            false
        }
    }

    /// Forgets entries no longer current or next.
    pub fn keep_only(&self, live: &HashSet<String>) {
        self.granted.lock().unwrap().retain(|entry, _| live.contains(entry));
    }
}

/// A single byte range from a `Range` header, against a body of `size` bytes: `(start, end)`
/// inclusive, or None for no range or one we don't serve (several ranges, past the end), which
/// is answered with the whole body.
pub fn parse_range(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let spec = header?.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || size == 0 {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            (size.saturating_sub(n), size - 1)
        }
        (start, "") => (start.parse().ok()?, size - 1),
        (start, end) => (start.parse().ok()?, end.parse::<u64>().ok()?.min(size - 1)),
    };
    (start <= end && start < size).then_some((start, end))
}

/// A body sent at `rate` bytes a second after its first `burst` bytes.
pub struct Paced<S> {
    inner: S,
    rate: f64,
    burst: u64,
    sent: u64,
    began: Instant,
    wait: Option<Pin<Box<Sleep>>>,
    held: Option<Bytes>,
}

impl<S> Paced<S> {
    /// Paces a stream of audio whose own rate is `bitrate` bits a second.
    pub fn new(inner: S, bitrate: u32) -> Self {
        let bytes_per_second = f64::from(bitrate.max(64_000)) / 8.0;
        Self {
            inner,
            rate: bytes_per_second * PACE,
            burst: ((bytes_per_second * BURST_SECONDS as f64) as u64).max(BURST_FLOOR),
            sent: 0,
            began: Instant::now(),
            wait: None,
            held: None,
        }
    }

    /// When the bytes sent so far are due, after the burst.
    fn due(&self) -> Instant {
        let beyond = self.sent.saturating_sub(self.burst) as f64;
        self.began + Duration::from_secs_f64(beyond / self.rate)
    }
}

impl<S, E> Stream for Paced<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    type Item = Result<Bytes, E>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = &mut *self;
        loop {
            if let Some(wait) = this.wait.as_mut() {
                if wait.as_mut().poll(cx).is_pending() {
                    return Poll::Pending;
                }
                this.wait = None;
            }
            let mut chunk = match this.held.take() {
                Some(chunk) => chunk,
                None => match Pin::new(&mut this.inner).poll_next(cx) {
                    Poll::Ready(Some(Ok(chunk))) => chunk,
                    other => return other,
                },
            };
            if chunk.is_empty() {
                continue;
            }
            let due = this.due();
            if due > Instant::now() {
                this.held = Some(chunk);
                this.wait = Some(Box::pin(tokio::time::sleep_until(due)));
                continue;
            }
            // A piece at a time: what the source hands over at once (hundreds of kilobytes from a
            // fast LAN) would otherwise leave in one burst at the line's full rate.
            if chunk.len() > PIECE {
                this.held = Some(chunk.split_off(PIECE));
            }
            this.sent += chunk.len() as u64;
            return Poll::Ready(Some(Ok(chunk)));
        }
    }
}

/// Bytes of the first [`HEAD_SECONDS`] seconds of a file of `size` bytes and `duration_ms`.
pub fn head_bytes(size: u64, duration_ms: u64) -> u64 {
    if duration_ms == 0 {
        return size;
    }
    (size.saturating_mul(HEAD_SECONDS * 1000) / duration_ms).max(256 * 1024).min(size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    #[test]
    fn hmac_matches_rfc_4231() {
        // Test case 2 needs a 4-byte key; ours are 32 bytes, so check case 1's shape on a padded
        // key against a reference computed the same way: HMAC is H(K^opad || H(K^ipad || m)).
        let key = [0x0bu8; 32];
        let mac = hmac(&key, b"Hi There");
        let mut block = [0u8; 64];
        block[..32].copy_from_slice(&key);
        let inner = Sha256::new().chain_update(block.map(|b| b ^ 0x36)).chain_update(b"Hi There").finalize();
        let outer: [u8; 32] = Sha256::new().chain_update(block.map(|b| b ^ 0x5c)).chain_update(inner).finalize().into();
        assert_eq!(mac, outer);
        // RFC 4231 test case 1 uses a 20-byte key of 0x0b; zero padding to 32 bytes is the same
        // key to HMAC (keys are zero padded to the block size), so the published value holds.
        let mut rfc_key = [0u8; 32];
        rfc_key[..20].copy_from_slice(&[0x0b; 20]);
        let expected = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";
        let got: String = hmac(&rfc_key, b"Hi There").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(got, expected);
    }

    fn grant() -> Grant {
        Grant {
            channel_id: "c1".into(),
            entry_id: "e1".into(),
            user_id: "u1".into(),
            quality: Quality::Lossless,
            expires: 1_000_000,
        }
    }

    #[test]
    fn tokens_verify_only_unchanged_unexpired_and_from_this_key() {
        let signer = Signer::new("secret");
        let token = signer.sign(&grant());
        assert_eq!(signer.verify(&token, 999_999), Some(grant()));
        assert_eq!(signer.verify(&token, 1_000_000), None, "expired");
        assert_eq!(Signer::new("other").verify(&token, 0), None, "another server's");
        let (payload, mac) = token.split_once('.').unwrap();
        let mut forged = grant();
        forged.user_id = "u2".into();
        let forged_payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());
        assert_eq!(signer.verify(&format!("{forged_payload}.{mac}"), 0), None, "a changed grant");
        assert_eq!(signer.verify(payload, 0), None);
        assert_eq!(signer.verify(&format!("{payload}.{}", &mac[1..]), 0), None);
    }

    #[test]
    fn the_budget_gives_lossless_while_it_fits() {
        // 10 Mbps, streams sent at 1.25 times their rate: eight listeners of a 1 Mbps CD-quality
        // file (10 Mbps sent), eleven of the library's average 0.7 Mbps one.
        let budget = Budget::new(10_000);
        let lossless = |entry: &str, n: usize, rate: u32| (0..n).filter(|i| budget.lossless(entry, &format!("u{i}"), rate, false)).count();
        assert_eq!(lossless("cd", 12, 1_000_000), 8);
        assert_eq!(lossless("average", 14, 700_000), 11);
        assert!(budget.lossless("cd", "u0", 1_000_000, false), "a listener keeps what they had");
        assert!(budget.lossless("cd", "old-mac", 1_000_000, true), "a player that can't play Opus");
        assert!(!budget.lossless("cd", "u9", 1_000_000, false), "and it counts");
        budget.keep_only(&HashSet::from(["average".to_string()]));
        assert_eq!(lossless("cd", 12, 1_000_000), 8, "forgotten, counted afresh");
    }

    #[test]
    fn ranges_are_one_span_inside_the_body() {
        assert_eq!(parse_range(Some("bytes=0-"), 100), Some((0, 99)));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), Some((10, 19)));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), Some((90, 99)));
        assert_eq!(parse_range(Some("bytes=-30"), 100), Some((70, 99)));
        assert_eq!(parse_range(Some("bytes=100-"), 100), None);
        assert_eq!(parse_range(Some("bytes=5-3"), 100), None);
        assert_eq!(parse_range(Some("bytes=0-1,5-9"), 100), None);
        assert_eq!(parse_range(Some("items=0-1"), 100), None);
        assert_eq!(parse_range(None, 100), None);
    }

    #[tokio::test(start_paused = true)]
    async fn bodies_burst_three_seconds_then_go_at_a_quarter_over_real_time() {
        // A 1 Mbps file: 125 kB a second of audio; the burst is 375 kB, then 156.25 kB a second.
        let chunks: Vec<Result<Bytes, ()>> = (0..100).map(|_| Ok(Bytes::from(vec![0u8; 12_500]))).collect();
        let mut body = Paced::new(futures::stream::iter(chunks), 1_000_000);
        let start = Instant::now();
        let mut sent = 0;
        let mut at_burst = None;
        while let Some(Ok(chunk)) = body.next().await {
            sent += chunk.len();
            if sent == 375_000 {
                at_burst = Some(start.elapsed());
            }
        }
        assert_eq!(sent, 1_250_000);
        assert_eq!(at_burst, Some(Duration::ZERO), "the burst goes at once");
        // The rest, 875 kB at 156.25 kB/s, takes 5.6 s (minus the last chunk's own share).
        let total = start.elapsed().as_secs_f64();
        assert!((5.4..=5.7).contains(&total), "{total}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_low_rate_still_bursts_enough_for_a_seek() {
        // Opus at 256 kbps: three seconds would be 96 kB; the floor sends 256 KiB at once.
        let chunks: Vec<Result<Bytes, ()>> = (0..40).map(|_| Ok(Bytes::from(vec![0u8; 16_384]))).collect();
        let mut body = Paced::new(futures::stream::iter(chunks), 256_000);
        let start = Instant::now();
        let mut sent = 0;
        while let Some(Ok(chunk)) = body.next().await {
            sent += chunk.len();
            if sent == BURST_FLOOR as usize {
                assert_eq!(start.elapsed(), Duration::ZERO);
            }
        }
        assert!(start.elapsed() > Duration::from_secs(5), "the rest is paced");
    }

    #[tokio::test(start_paused = true)]
    async fn a_big_chunk_goes_out_in_small_pieces_on_time() {
        // A megabyte read at once from the LAN leaves in 16 KB pieces, each when it is due.
        let mut body = Paced::new(futures::stream::iter([Ok::<_, ()>(Bytes::from(vec![0u8; 1_000_000]))]), 1_000_000);
        let start = Instant::now();
        let (mut pieces, mut largest, mut sent) = (0, 0, 0);
        let mut gaps = Vec::new();
        let mut last = start;
        while let Some(Ok(piece)) = body.next().await {
            pieces += 1;
            largest = largest.max(piece.len());
            sent += piece.len();
            gaps.push(last.elapsed());
            last = Instant::now();
        }
        assert_eq!(sent, 1_000_000);
        assert_eq!(largest, 16 * 1024);
        assert!(pieces >= 61, "{pieces}");
        // Past the burst, no piece waits more than its own share (16 KB at 156.25 kB/s: 105 ms).
        assert!(gaps.iter().all(|g| *g <= Duration::from_millis(106)), "{gaps:?}");
        let total = start.elapsed().as_secs_f64();
        assert!((3.8..=4.1).contains(&total), "{total}");
    }

    #[test]
    fn a_preload_gets_fifteen_seconds() {
        assert_eq!(head_bytes(30_000_000, 240_000), 1_875_000);
        assert_eq!(head_bytes(100_000, 240_000), 100_000, "never more than the file");
        assert_eq!(head_bytes(1_000_000, 240_000), 262_144, "at least 256 KB");
    }
}
