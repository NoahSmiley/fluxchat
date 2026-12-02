use axum::{
    extract::{Query, State},
    http::header::{LOCATION, USER_AGENT},
    Json,
};
use regex_lite::{Captures, Regex};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::LinkPreview;
use crate::AppState;

const CACHE_HOURS: i64 = 24;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
/// Only the start of a page is read; the metadata lives in `<head>`.
const MAX_PAGE_BYTES: usize = 512 * 1024;
const MAX_REDIRECTS: usize = 5;

static OG_PROPERTY_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<meta[^>]*property\s*=\s*["']og:(\w+)["'][^>]*content\s*=\s*["']([^"']*)["']"#)
        .expect("valid regex")
});
static OG_CONTENT_FIRST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<meta[^>]*content\s*=\s*["']([^"']*)["'][^>]*property\s*=\s*["']og:(\w+)["']"#)
        .expect("valid regex")
});
static TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<title[^>]*>([^<]+)</title>").expect("valid regex"));

#[derive(Deserialize)]
pub struct LinkPreviewQuery {
    url: Option<String>,
}

#[derive(Serialize)]
pub struct Preview {
    url: String,
    title: Option<String>,
    description: Option<String>,
    image: Option<String>,
    domain: Option<String>,
}

#[derive(Default)]
struct Metadata {
    title: Option<String>,
    description: Option<String>,
    image: Option<String>,
}

impl Metadata {
    fn is_empty(&self) -> bool {
        self.title.is_none() && self.description.is_none() && self.image.is_none()
    }
}

/// GET /api/link-preview?url=...
pub async fn link_preview(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    Query(query): Query<LinkPreviewQuery>,
) -> AppResult<Json<Preview>> {
    let url = query
        .url
        .filter(|u| !u.is_empty())
        .ok_or_else(|| AppError::bad_request("Missing url parameter"))?;

    let cached: Option<LinkPreview> = sqlx::query_as("SELECT * FROM link_previews WHERE url = ?")
        .bind(&url)
        .fetch_optional(&state.db)
        .await?;
    if let Some(cached) = cached.filter(is_fresh) {
        return Ok(Json(Preview {
            url: cached.url,
            title: cached.title,
            description: cached.description,
            image: cached.image,
            domain: cached.domain,
        }));
    }

    let domain = url::Url::parse(&url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string));

    let metadata = match youtube_oembed(&state.http, &url).await {
        Some(metadata) => metadata,
        None => scrape(&url).await.unwrap_or_default(),
    };

    if !metadata.is_empty() {
        let cached = sqlx::query(
            "INSERT OR REPLACE INTO link_previews (url, title, description, image, domain, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&url)
        .bind(&metadata.title)
        .bind(&metadata.description)
        .bind(&metadata.image)
        .bind(&domain)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await;
        if let Err(e) = cached {
            tracing::warn!("Caching link preview for {url}: {e}");
        }
    }

    Ok(Json(Preview {
        url,
        title: metadata.title,
        description: metadata.description,
        image: metadata.image,
        domain,
    }))
}

fn is_fresh(preview: &LinkPreview) -> bool {
    chrono::DateTime::parse_from_rfc3339(&preview.fetched_at).is_ok_and(|fetched| {
        chrono::Utc::now()
            .signed_duration_since(fetched)
            .num_hours()
            < CACHE_HOURS
    })
}

/// Title, author and thumbnail for YouTube links, which serve no useful Open Graph tags.
async fn youtube_oembed(http: &reqwest::Client, url: &str) -> Option<Metadata> {
    let is_youtube = ["youtube.com/watch", "youtu.be/", "youtube.com/shorts/"]
        .iter()
        .any(|pattern| url.contains(pattern));
    if !is_youtube {
        return None;
    }

    let response = http
        .get("https://www.youtube.com/oembed")
        .query(&[("url", url), ("format", "json")])
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success())?;
    let json: serde_json::Value = response.json().await.ok()?;
    let field = |name: &str| json.get(name).and_then(|v| v.as_str()).map(str::to_string);
    Some(Metadata {
        title: field("title"),
        description: field("author_name"),
        image: field("thumbnail_url"),
    })
}

/// Open Graph metadata from the start of the page. `None` if the page could not
/// be fetched, or lives on a private network.
async fn scrape(url: &str) -> Option<Metadata> {
    let mut response = fetch_public(url).await?;

    let mut page = Vec::new();
    while page.len() < MAX_PAGE_BYTES {
        match response.chunk().await {
            Ok(Some(chunk)) => page.extend_from_slice(&chunk),
            _ => break,
        }
    }
    page.truncate(MAX_PAGE_BYTES);
    let html = String::from_utf8_lossy(&page);

    Some(Metadata {
        title: og_tag(&html, "title").or_else(|| html_title(&html)),
        description: og_tag(&html, "description"),
        image: og_tag(&html, "image"),
    })
}

/// GETs a URL only if it and every redirect it leads to resolve to public
/// addresses, so link previews can't be used to reach the server's own network.
/// Each request is pinned to the address that was checked, which closes the
/// window for DNS rebinding between the check and the connection.
async fn fetch_public(url: &str) -> Option<reqwest::Response> {
    let mut url = url::Url::parse(url).ok()?;
    for _ in 0..=MAX_REDIRECTS {
        let addr = public_address(&url).await?;
        let mut client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(FETCH_TIMEOUT);
        if let Some(url::Host::Domain(domain)) = url.host() {
            client = client.resolve(domain, addr);
        }
        let response = client
            .build()
            .ok()?
            .get(url.clone())
            .header(USER_AGENT, "Mozilla/5.0 (compatible; FluxBot/1.0)")
            .send()
            .await
            .ok()?;
        if !response.status().is_redirection() {
            return Some(response);
        }
        let location = response.headers().get(LOCATION)?.to_str().ok()?;
        url = url.join(location).ok()?;
    }
    None
}

/// The address to connect to, if the URL is http(s) and every address its host
/// resolves to is public.
async fn public_address(url: &url::Url) -> Option<SocketAddr> {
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
    if addrs.is_empty() || !addrs.iter().all(|addr| is_public(addr.ip())) {
        return None;
    }
    addrs.first().copied()
}

/// False for loopback, private, link-local, shared, documentation, multicast and
/// other special-purpose ranges, including IPv4 addresses embedded in IPv6.
fn is_public(ip: IpAddr) -> bool {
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

/// The first `<meta property="og:{name}" content="...">`, with attributes in either order.
fn og_tag(html: &str, name: &str) -> Option<String> {
    let group = |caps: &Captures, i| caps.get(i).map_or("", |m| m.as_str()).to_string();
    let content = OG_PROPERTY_FIRST
        .captures_iter(html)
        .find(|caps| group(caps, 1) == name)
        .map(|caps| group(&caps, 2))
        .or_else(|| {
            OG_CONTENT_FIRST
                .captures_iter(html)
                .find(|caps| group(caps, 2) == name)
                .map(|caps| group(&caps, 1))
        })?;
    Some(html_decode(&content))
}

fn html_title(html: &str) -> Option<String> {
    let title = TITLE.captures(html)?.get(1)?;
    Some(html_decode(title.as_str().trim()))
}

fn html_decode(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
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
        for url in [
            "http://127.0.0.1:3001/api/health",
            "http://localhost/",
            "http://[::1]/",
            "http://192.168.0.1/",
            "http://169.254.169.254/latest/meta-data/",
            "file:///etc/passwd",
            "ftp://example.com/",
        ] {
            let parsed = url::Url::parse(url).unwrap();
            assert!(
                public_address(&parsed).await.is_none(),
                "{url} should be refused"
            );
        }
    }

    #[test]
    fn reads_open_graph_tags_in_either_attribute_order() {
        let html = r#"<head>
            <meta property="og:title" content="Tom &amp; Jerry">
            <meta content="A cat and a mouse" property="og:description" />
            <title>Fallback</title>
        </head>"#;
        assert_eq!(og_tag(html, "title").as_deref(), Some("Tom & Jerry"));
        assert_eq!(
            og_tag(html, "description").as_deref(),
            Some("A cat and a mouse")
        );
        assert_eq!(og_tag(html, "image"), None);
        assert_eq!(html_title(html).as_deref(), Some("Fallback"));
    }
}
