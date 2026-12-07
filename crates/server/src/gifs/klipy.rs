//! KLIPY's GIF API, native v1 (docs.klipy.com): trending, search, look-up by slug and the share
//! trigger. The app key goes in the path of every call, so no address is ever logged or put in an
//! error here; failures are logged by what was asked for. Results keep KLIPY's order and every
//! item it returns, and media addresses are used exactly as given, but only from KLIPY's media
//! hosts (`GifConfig::klipy_media`). Its answers aren't cached.

use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;

use super::{GifConfig, Item, Medium, Page, ProviderError};

/// KLIPY's site. Share links are `https://klipy.com/gifs/{slug}`.
pub const SITE: &str = "klipy.com";
pub const SHARE_PREFIX: &str = "https://klipy.com/gifs/";
/// Results a page; KLIPY takes 8 to 50.
const PER_PAGE: &str = "24";
/// The formats asked for: the picker's WebP, the message's MP4, and stills.
const FORMATS: &str = "webp,mp4,jpg";

pub struct Klipy {
    http: reqwest::Client,
    api: String,
    key: String,
    content_filter: &'static str,
    locale: Option<String>,
    /// Origins media may come from (`https://static.klipy.com` and its siblings).
    media: Vec<String>,
}

#[derive(Deserialize)]
struct Answer<T> {
    #[serde(default)]
    result: bool,
    data: Option<T>,
}

#[derive(Deserialize)]
struct PageData {
    #[serde(default)]
    data: Vec<RawItem>,
    #[serde(default)]
    has_next: bool,
}

#[derive(Deserialize)]
struct RawItem {
    #[serde(default)]
    slug: String,
    #[serde(default)]
    title: String,
    /// `gif`; an ad would be `ad` (ads stay off for Flux's key: the app can't show them).
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    file: HashMap<String, HashMap<String, RawFile>>,
}

#[derive(Deserialize)]
struct RawFile {
    url: String,
    width: u32,
    height: u32,
}

/// A KLIPY slug: what its share links and look-ups name a GIF by.
pub fn is_slug(id: &str) -> bool {
    (1..=100).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The slug a share link (`https://klipy.com/gifs/{slug}`) names.
pub fn id_in(url: &url::Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if !matches!(url.scheme(), "https" | "http") || !(host == SITE || host == format!("www.{SITE}"))
    {
        return None;
    }
    let mut segments = url.path_segments()?.filter(|s| !s.is_empty());
    let (Some("gifs"), Some(slug), None) = (segments.next(), segments.next(), segments.next())
    else {
        return None;
    };
    is_slug(slug).then(|| slug.to_string())
}

impl Klipy {
    pub fn new(config: &GifConfig, key: &str) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(8))
            .user_agent("Flux")
            .build()?;
        Ok(Self {
            http,
            api: config.klipy_api.trim_end_matches('/').to_string(),
            key: key.to_string(),
            content_filter: config.content_filter.as_str(),
            locale: config.locale.clone(),
            media: config.klipy_media.clone(),
        })
    }

    fn endpoint(&self, path: &str, query: &[(&str, &str)]) -> Result<url::Url, ProviderError> {
        let base = format!("{}/{}/gifs/{path}", self.api, self.key);
        url::Url::parse_with_params(&base, query).map_err(|_| ProviderError::BadAnswer)
    }

    /// GETs (or POSTs `body` to) `url`, and reads KLIPY's answer. `what` names the call in logs.
    async fn call<T: for<'de> Deserialize<'de>>(
        &self,
        what: &str,
        url: url::Url,
        body: Option<serde_json::Value>,
    ) -> Result<Option<T>, ProviderError> {
        let request = match body {
            Some(body) => self.http.post(url).json(&body),
            None => self.http.get(url),
        };
        let response = request.send().await.map_err(|e| {
            tracing::warn!("KLIPY {what}: {}", e.without_url());
            ProviderError::Unavailable
        })?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            tracing::error!("KLIPY {what}: the app key was refused ({status})");
            return Err(ProviderError::Refused);
        }
        if !status.is_success() {
            tracing::warn!("KLIPY {what}: {status}");
            return Err(ProviderError::Unavailable);
        }
        let bytes = response.bytes().await.map_err(|e| {
            tracing::warn!("KLIPY {what}: {}", e.without_url());
            ProviderError::Unavailable
        })?;
        let answer: Answer<T> = serde_json::from_slice(&bytes).map_err(|e| {
            tracing::warn!("KLIPY {what}: unreadable answer ({e})");
            ProviderError::BadAnswer
        })?;
        if !answer.result {
            tracing::warn!("KLIPY {what}: the answer says it failed");
            return Err(ProviderError::BadAnswer);
        }
        Ok(answer.data)
    }

    fn listing<'a>(&'a self, customer: &'a str, page: &'a str) -> Vec<(&'a str, &'a str)> {
        let mut query = vec![
            ("page", page),
            ("per_page", PER_PAGE),
            ("customer_id", customer),
            ("content_filter", self.content_filter),
            ("format_filter", FORMATS),
        ];
        if let Some(locale) = self.locale.as_deref() {
            query.push(("locale", locale));
        }
        query
    }

    fn page_of(&self, data: Option<PageData>) -> Page {
        let data = data.unwrap_or(PageData {
            data: Vec::new(),
            has_next: false,
        });
        Page {
            items: data
                .data
                .into_iter()
                .filter_map(|raw| self.item(raw))
                .collect(),
            has_next: data.has_next,
        }
    }

    pub async fn trending(&self, page: u32, customer: &str) -> Result<Page, ProviderError> {
        let page = page.to_string();
        let url = self.endpoint("trending", &self.listing(customer, &page))?;
        Ok(self.page_of(self.call("trending", url, None).await?))
    }

    pub async fn search(
        &self,
        query: &str,
        page: u32,
        customer: &str,
    ) -> Result<Page, ProviderError> {
        let page = page.to_string();
        let mut params = self.listing(customer, &page);
        params.insert(0, ("q", query));
        let url = self.endpoint("search", &params)?;
        Ok(self.page_of(self.call("search", url, None).await?))
    }

    /// The GIFs with these slugs (unknown ones are left out), as KLIPY asks favorites and shared
    /// links to be shown: looked up again, never kept.
    pub async fn items(&self, ids: &[String]) -> Result<Vec<Item>, ProviderError> {
        let ids: Vec<&str> = ids
            .iter()
            .map(String::as_str)
            .filter(|id| is_slug(id))
            .collect();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let url = self.endpoint("items", &[("slugs", &ids.join(","))])?;
        Ok(self.page_of(self.call("items", url, None).await?).items)
    }

    /// Tells KLIPY a GIF was sent, with the search that found it (empty from trending).
    pub async fn share(&self, id: &str, customer: &str, query: &str) -> Result<(), ProviderError> {
        if !is_slug(id) {
            return Err(ProviderError::BadAnswer);
        }
        let url = self.endpoint(&format!("share/{id}"), &[])?;
        let body = serde_json::json!({ "customer_id": customer, "q": query });
        self.call::<serde_json::Value>("share", url, Some(body))
            .await
            .map(|_| ())
    }

    /// A GIF Flux can show: KLIPY's small WebP (else its small still) for the picker and its
    /// medium MP4 (else another size's) for messages, each on one of KLIPY's media hosts.
    fn item(&self, raw: RawItem) -> Option<Item> {
        if raw.kind != "gif" || !is_slug(&raw.slug) {
            return None;
        }
        let pick = |choices: &[(&str, &str, &'static str)]| {
            choices.iter().find_map(|(size, format, content_type)| {
                let file = raw.file.get(*size)?.get(*format)?;
                (file.width > 0 && file.height > 0 && self.media_url(&file.url).is_some()).then(
                    || Medium {
                        url: file.url.clone(),
                        width: file.width,
                        height: file.height,
                        content_type,
                    },
                )
            })
        };
        let preview = pick(&[
            ("sm", "webp", "image/webp"),
            ("xs", "webp", "image/webp"),
            ("sm", "jpg", "image/jpeg"),
        ])?;
        let full = pick(&[
            ("md", "mp4", "video/mp4"),
            ("sm", "mp4", "video/mp4"),
            ("hd", "mp4", "video/mp4"),
        ])?;
        Some(Item {
            id: raw.slug,
            title: raw.title,
            preview,
            full,
        })
    }

    /// `url`, if it is on one of KLIPY's media hosts: the only addresses Flux fetches for KLIPY.
    pub fn media_url(&self, url: &str) -> Option<url::Url> {
        let parsed = url::Url::parse(url).ok()?;
        let origin = parsed.origin().ascii_serialization();
        self.media.contains(&origin).then_some(parsed)
    }

    /// Whether a redirect from a media host stays on KLIPY's media hosts.
    pub fn allows(&self, url: &url::Url) -> bool {
        self.media_url(url.as_str()).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_share_links() {
        let id = |s: &str| id_in(&url::Url::parse(s).unwrap());
        assert_eq!(
            id("https://klipy.com/gifs/hello-hi-662").as_deref(),
            Some("hello-hi-662")
        );
        assert_eq!(
            id("https://www.klipy.com/gifs/hello-hi-662/").as_deref(),
            Some("hello-hi-662")
        );
        for other in [
            "https://klipy.com/gifs/",
            "https://klipy.com/stickers/hello",
            "https://klipy.com/gifs/a/b",
            "https://evil.com/gifs/hello",
            "https://klipy.com.evil.com/gifs/hello",
            "https://klipy.com/gifs/hello%2Fthere",
        ] {
            assert_eq!(id(other), None, "{other}");
        }
    }

    #[test]
    fn only_klipys_media_hosts_count() {
        let klipy = Klipy::new(&GifConfig::default(), "key").unwrap();
        assert!(klipy
            .media_url("https://static.klipy.com/ii/ab/14/af/x.webp")
            .is_some());
        assert!(klipy
            .media_url("https://static2.klipy.com/ii/ab/x.mp4")
            .is_some());
        for other in [
            "http://static.klipy.com/x.webp",
            "https://static.klipy.com.evil.com/x.webp",
            "https://evil.com/x.webp",
            "https://static.klipy.com:8443/x.webp",
            "file:///etc/passwd",
        ] {
            assert!(klipy.media_url(other).is_none(), "{other}");
        }
    }
}
