//! Outbound requests for link previews. Every request, and every redirect it
//! leads to, may only reach public addresses: link previews must never become a
//! way to reach the server's own network. Each hop is pinned to the address that
//! was checked, which closes the window for DNS rebinding between the check and
//! the connection.

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_LANGUAGE, LOCATION, USER_AGENT};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

pub const AGENT: &str = "Mozilla/5.0 (compatible; FluxBot/1.0; link previews)";
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Clone, Default)]
pub struct Fetcher {
    /// Exact non-public addresses that may be reached anyway. Empty outside tests.
    allow: Vec<SocketAddr>,
}

/// How to make a request.
pub struct Request<'a> {
    pub accept: &'a str,
    /// For the whole request when `streaming` is false; otherwise between reads.
    pub timeout: Duration,
    pub streaming: bool,
    pub headers: HeaderMap,
}

impl Request<'_> {
    pub fn page() -> Self {
        Self {
            accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
            timeout: Duration::from_secs(6),
            streaming: false,
            headers: HeaderMap::new(),
        }
    }

    pub fn json() -> Self {
        Self {
            accept: "application/json",
            ..Self::page()
        }
    }

    pub fn media() -> Self {
        Self {
            // No AVIF: older WebKit (macOS before 13) cannot show it.
            accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
            timeout: Duration::from_secs(10),
            ..Self::page()
        }
    }
}

pub struct Fetched {
    /// Where the last redirect led.
    pub url: url::Url,
    pub response: reqwest::Response,
}

impl Fetcher {
    pub fn new(allow: Vec<SocketAddr>) -> Self {
        Self { allow }
    }

    /// GETs `url`, following up to five redirects, each checked anew. `None` if
    /// any hop is refused or fails. Error statuses are returned, not refused.
    pub async fn get(&self, url: &url::Url, request: &Request<'_>) -> Option<Fetched> {
        self.get_within(url, request, &|_| true).await
    }

    /// As `get`, but every hop, the first included, must also be one `allowed` takes: a redirect
    /// anywhere else is refused (GIF media stay on their provider's media hosts, crate::gifs).
    pub async fn get_within(
        &self,
        url: &url::Url,
        request: &Request<'_>,
        allowed: &(dyn Fn(&url::Url) -> bool + Sync),
    ) -> Option<Fetched> {
        let mut url = url.clone();
        for _ in 0..=MAX_REDIRECTS {
            if !allowed(&url) {
                return None;
            }
            let addr = self.public_address(&url).await?;
            let mut client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(CONNECT_TIMEOUT);
            client = if request.streaming {
                client.read_timeout(request.timeout)
            } else {
                client.timeout(request.timeout)
            };
            if let Some(url::Host::Domain(domain)) = url.host() {
                client = client.resolve(domain, addr);
            }
            let response = client
                .build()
                .ok()?
                .get(url.clone())
                .header(USER_AGENT, AGENT)
                .header(ACCEPT, request.accept)
                .header(ACCEPT_LANGUAGE, HeaderValue::from_static("en-US,en;q=0.8"))
                .headers(request.headers.clone())
                .send()
                .await
                .ok()?;
            if !response.status().is_redirection() {
                return Some(Fetched { url, response });
            }
            let location = response.headers().get(LOCATION)?.to_str().ok()?;
            url = url.join(location).ok()?;
        }
        None
    }

    /// A successful response's JSON, read up to 2 MB.
    pub async fn json<T: serde::de::DeserializeOwned>(&self, url: &url::Url) -> Option<T> {
        let fetched = self.get(url, &Request::json()).await?;
        if !fetched.response.status().is_success() {
            return None;
        }
        let body = read_capped(fetched.response, 2 * 1024 * 1024).await?;
        serde_json::from_slice(&body).ok()
    }

    /// The address to connect to, if the URL is http(s) and every address its
    /// host resolves to may be reached.
    pub async fn public_address(&self, url: &url::Url) -> Option<SocketAddr> {
        if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        let port = url.port_or_known_default()?;
        let addrs: Vec<SocketAddr> = match url.host()? {
            url::Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
            url::Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
            url::Host::Domain(domain) => tokio::net::lookup_host((domain, port))
                .await
                .ok()?
                .collect(),
        };
        if addrs.is_empty() || !addrs.iter().all(|addr| self.allowed(addr)) {
            return None;
        }
        addrs.first().copied()
    }

    fn allowed(&self, addr: &SocketAddr) -> bool {
        is_public(addr.ip()) || self.allow.contains(addr)
    }
}

/// The start of a body, at most `limit` bytes; the rest is not read. For pages,
/// whose metadata is at the top.
pub async fn read_prefix(mut response: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut body = Vec::new();
    while body.len() < limit {
        match response.chunk().await {
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            _ => break,
        }
    }
    body.truncate(limit);
    body
}

/// The whole body, or `None` if it is larger than `limit` bytes or fails.
pub async fn read_capped(mut response: reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        body.extend_from_slice(&chunk);
        if body.len() > limit {
            return None;
        }
    }
    Some(body)
}

/// False for loopback, private, link-local, shared, documentation, multicast and
/// other special-purpose ranges, including IPv4 addresses embedded in IPv6.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_v4(ip),
        IpAddr::V6(ip) => is_public_v6(ip),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || a == 0
        || a >= 240
        || (a == 100 && (64..128).contains(&b)) // shared address space (CGNAT)
        || (a == 192 && b == 0 && c == 0) // IETF protocol assignments
        || (a == 198 && (b == 18 || b == 19))) // benchmarking
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let s = ip.segments();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // unique local
        || (s[0] & 0xffc0) == 0xfe80 // link local
        || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
        || (s[0] == 0x2001 && s[1] == 0) // Teredo
        || s[0] == 0x2002 // 6to4
        || (s[0] == 0x0064 && s[1] == 0xff9b) // NAT64
        || (s[0] == 0x0100 && s[1..4] == [0, 0, 0])) // discard
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_special_addresses_are_not_public() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.0.43",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "198.18.0.1",
            "::1",
            "::",
            "fe80::1",
            "fd00::1",
            "::ffff:192.168.0.1",
            "::ffff:127.0.0.1",
            "64:ff9b::a00:1",
            "2002:c0a8:1::1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip} should not be public");
        }
        for ip in [
            "1.1.1.1",
            "76.181.193.138",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            assert!(is_public(ip.parse().unwrap()), "{ip} should be public");
        }
    }

    #[tokio::test]
    async fn refuses_urls_on_private_networks() {
        let fetcher = Fetcher::default();
        for url in [
            "http://127.0.0.1:3001/api/health",
            "http://localhost/",
            "http://[::1]/",
            "http://192.168.0.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://0x7f000001/",
            "http://2130706433/",
            "file:///etc/passwd",
            "ftp://example.com/",
        ] {
            let parsed = url::Url::parse(url).unwrap();
            assert!(
                fetcher.public_address(&parsed).await.is_none(),
                "{url} should be refused"
            );
        }
    }

    #[tokio::test]
    async fn allows_only_the_exact_listed_address() {
        let allowed: SocketAddr = "127.0.0.1:4321".parse().unwrap();
        let fetcher = Fetcher::new(vec![allowed]);
        let ok = url::Url::parse("http://127.0.0.1:4321/page").unwrap();
        let other_port = url::Url::parse("http://127.0.0.1:4322/page").unwrap();
        assert_eq!(fetcher.public_address(&ok).await, Some(allowed));
        assert_eq!(fetcher.public_address(&other_port).await, None);
    }
}
