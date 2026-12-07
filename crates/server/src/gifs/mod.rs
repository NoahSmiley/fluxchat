//! GIFs: search, trending and favorites through a provider whose key only the server holds
//! (KLIPY; a fake one for tests and the dev stack), and the media path that shows them.
//!
//! The server is not an open proxy. The app sends a search text, a page or a GIF's id, never an
//! address. What comes back names media only by Flux media ids (`/api/embed-media/{id}`), each
//! registered for an address that came from the provider's own answer, on one of its media hosts,
//! and streamed through on request without a copy being kept (`serve_media`). Every person's
//! look-ups are counted (30 a minute), and identical ones under way share one call.

pub mod fake;
pub mod klipy;
pub mod routes;

use axum::http::HeaderMap;
use axum::response::Response;
use futures::future::{BoxFuture, FutureExt, Shared};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::embeds::media::{MediaRow, MediaStore};
use crate::embeds::model::{Embed, EmbedKind, Media, Provider as EmbedProvider};
use crate::error::{AppError, AppResult};

/// How the server reaches its GIF provider (`GIF_*` in the environment).
#[derive(Clone)]
pub struct GifConfig {
    /// `klipy` or `fake` (`GIF_PROVIDER`). Without one, or KLIPY without a key, GIFs are off.
    pub provider: Option<ProviderKind>,
    /// KLIPY's app key (`GIF_API_KEY`). It goes in the path of every call, so it never appears in
    /// a log line or an error.
    pub api_key: Option<String>,
    /// KLIPY's content filter (`GIF_CONTENT_FILTER`): off, low (G to PG-13, the default), medium or
    /// high.
    pub content_filter: ContentFilter,
    /// The country results are tuned for (`GIF_LOCALE`, ISO 3166 alpha-2), if any.
    pub locale: Option<String>,
    /// KLIPY's API, and the origins its media may come from. Tests point both at a local server;
    /// never read from the environment.
    pub klipy_api: String,
    pub klipy_media: Vec<String>,
    /// Most look-ups (search, trending, favorites, share) one person may make a minute.
    pub lookups_per_minute: usize,
}

impl Default for GifConfig {
    fn default() -> Self {
        Self {
            provider: None,
            api_key: None,
            content_filter: ContentFilter::Low,
            locale: None,
            klipy_api: "https://api.klipy.com/api/v1".into(),
            klipy_media: [
                "https://static.klipy.com",
                "https://static1.klipy.com",
                "https://static2.klipy.com",
            ]
            .map(String::from)
            .to_vec(),
            lookups_per_minute: 30,
        }
    }
}

impl GifConfig {
    pub fn from_env() -> Self {
        let var = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let provider = match var("GIF_PROVIDER")
            .map(|p| p.to_ascii_lowercase())
            .as_deref()
        {
            None => None,
            Some("klipy") => Some(ProviderKind::Klipy),
            Some("fake") => {
                tracing::warn!("GIF_PROVIDER=fake: GIFs come from the built-in test provider");
                Some(ProviderKind::Fake)
            }
            Some(other) => {
                tracing::warn!("GIF_PROVIDER={other} isn't klipy or fake: GIFs are off");
                None
            }
        };
        let content_filter = match var("GIF_CONTENT_FILTER") {
            None => ContentFilter::Low,
            Some(value) => ContentFilter::parse(&value).unwrap_or_else(|| {
                tracing::warn!(
                    "GIF_CONTENT_FILTER={value} isn't off, low, medium or high: using low"
                );
                ContentFilter::Low
            }),
        };
        let locale = var("GIF_LOCALE").and_then(|value| {
            let valid = value.len() == 2 && value.bytes().all(|b| b.is_ascii_alphabetic());
            if !valid {
                tracing::warn!("GIF_LOCALE={value} isn't a two-letter country code: left out");
            }
            valid.then(|| value.to_ascii_lowercase())
        });
        Self {
            provider,
            api_key: var("GIF_API_KEY"),
            content_filter,
            locale,
            ..Self::default()
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderKind {
    Klipy,
    Fake,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentFilter {
    Off,
    Low,
    Medium,
    High,
}

impl ContentFilter {
    fn parse(value: &str) -> Option<Self> {
        Some(match value.to_ascii_lowercase().as_str() {
            "off" => Self::Off,
            "low" => Self::Low,
            "medium" => Self::Medium,
            "high" => Self::High,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

/// One of a GIF's files as the provider names it: never sent to the app.
#[derive(Clone, Debug)]
pub struct Medium {
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub content_type: &'static str,
}

/// A GIF as the provider describes it, before its media are registered.
#[derive(Clone, Debug)]
pub struct Item {
    /// The provider's id for it (KLIPY's slug).
    pub id: String,
    pub title: String,
    /// The picker's animation (KLIPY: the small WebP).
    pub preview: Medium,
    /// The message's: an MP4 played as a looping, muted video (KLIPY: the medium one).
    pub full: Medium,
}

/// A page of results, in the provider's order.
#[derive(Clone, Debug, Default)]
pub struct Page {
    pub items: Vec<Item>,
    pub has_next: bool,
}

/// What went wrong reaching the provider. Its details are logged where they happen (without the
/// key); the app hears one plain line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderError {
    /// It couldn't be reached, timed out, or answered with an error.
    Unavailable,
    /// It refused the key.
    Refused,
    /// Its answer wasn't what its documentation describes.
    BadAnswer,
}

/// Where a registered medium's bytes come from when the app asks for it.
pub enum Source {
    /// Built into the server (the fake provider's).
    Bytes(&'static [u8]),
    /// The provider's media host, fetched for the request and streamed through.
    Remote(url::Url),
}

pub enum Provider {
    Klipy(klipy::Klipy),
    Fake(fake::Fake),
}

impl Provider {
    /// The name the picker shows ("Search KLIPY", which KLIPY requires).
    pub fn name(&self) -> &'static str {
        match self {
            Self::Klipy(_) => "KLIPY",
            Self::Fake(_) => fake::NAME,
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Self::Klipy(_) => "klipy",
            Self::Fake(_) => "fake",
        }
    }

    async fn trending(&self, page: u32, customer: &str) -> Result<Page, ProviderError> {
        match self {
            Self::Klipy(k) => k.trending(page, customer).await,
            Self::Fake(f) => Ok(f.trending(page)),
        }
    }

    async fn search(&self, query: &str, page: u32, customer: &str) -> Result<Page, ProviderError> {
        match self {
            Self::Klipy(k) => k.search(query, page, customer).await,
            Self::Fake(f) => Ok(f.search(query, page)),
        }
    }

    async fn items(&self, ids: &[String]) -> Result<Vec<Item>, ProviderError> {
        match self {
            Self::Klipy(k) => k.items(ids).await,
            Self::Fake(f) => Ok(f.items(ids)),
        }
    }

    async fn share(&self, id: &str, customer: &str, query: &str) -> Result<(), ProviderError> {
        match self {
            Self::Klipy(k) => k.share(id, customer, query).await,
            Self::Fake(_) => Ok(()),
        }
    }

    /// The page on the provider's site a message that sends the GIF links to.
    pub fn share_url(&self, id: &str) -> String {
        match self {
            Self::Klipy(_) => format!("{}{id}", klipy::SHARE_PREFIX),
            Self::Fake(_) => format!("{}{id}", fake::SHARE_PREFIX),
        }
    }

    /// Where the share links start, so the app can tell a GIF's link in a DM.
    pub fn share_prefix(&self) -> &'static str {
        match self {
            Self::Klipy(_) => klipy::SHARE_PREFIX,
            Self::Fake(_) => fake::SHARE_PREFIX,
        }
    }

    /// The GIF a share link names, if it is one of this provider's.
    pub fn id_in(&self, url: &url::Url) -> Option<String> {
        match self {
            Self::Klipy(_) => klipy::id_in(url),
            Self::Fake(_) => fake::id_in(url),
        }
    }

    /// Where a medium this provider named comes from; `None` for any other address.
    fn source(&self, url: &str) -> Option<Source> {
        match self {
            Self::Klipy(k) => k.media_url(url).map(Source::Remote),
            Self::Fake(_) => fake::bytes(url).map(Source::Bytes),
        }
    }
}

/// A GIF as the app gets it: never a provider's address, only Flux media ids.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gif {
    pub id: String,
    pub title: String,
    /// Its page on the provider's site: what a message that sends it says.
    pub url: String,
    pub preview: GifMedia,
    pub full: GifMedia,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GifMedia {
    /// The media proxy's id: `/api/embed-media/{id}`.
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub content_type: String,
}

type Lookup = Shared<BoxFuture<'static, Result<Arc<Page>, ProviderError>>>;

const MINUTE: Duration = Duration::from_secs(60);

pub struct Gifs {
    provider: Option<Arc<Provider>>,
    lookups_per_minute: usize,
    /// The key `customer_id`s are made with.
    secret: Vec<u8>,
    limits: crate::limits::Limits,
    /// Look-ups under way, so identical ones share a call. Nothing is kept once one is done.
    pending: Mutex<HashMap<String, Lookup>>,
}

impl Gifs {
    /// The configured provider; `secret` makes the hashed ids KLIPY gets for each person.
    pub fn new(config: &GifConfig, secret: &str) -> reqwest::Result<Self> {
        let provider = match (config.provider, config.api_key.as_deref()) {
            (Some(ProviderKind::Klipy), Some(key)) => {
                Some(Provider::Klipy(klipy::Klipy::new(config, key)?))
            }
            (Some(ProviderKind::Fake), _) => Some(Provider::Fake(fake::Fake)),
            _ => None,
        };
        Ok(Self {
            provider: provider.map(Arc::new),
            lookups_per_minute: config.lookups_per_minute,
            secret: secret.as_bytes().to_vec(),
            limits: crate::limits::Limits::default(),
            pending: Mutex::default(),
        })
    }

    pub fn provider(&self) -> Option<&Provider> {
        self.provider.as_deref()
    }

    /// A stable id for a person that isn't their id: HMAC-SHA-256 of it with the server's secret.
    pub fn customer_id(&self, user_id: &str) -> String {
        let mac = hmac_sha256(
            &self.secret,
            format!("flux-gif-customer\0{user_id}").as_bytes(),
        );
        mac[..16].iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Counts one look-up for `user_id`; 429 past the limit.
    fn count(&self, user_id: &str) -> AppResult<()> {
        if self
            .limits
            .allow(&format!("gifs:{user_id}"), self.lookups_per_minute, MINUTE)
        {
            Ok(())
        } else {
            Err(AppError::new(
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                "That's a lot of GIFs. Try again in a minute.",
            ))
        }
    }

    /// Trending or a search's results (`query`), shared with an identical look-up under way.
    async fn page(
        self: &Arc<Self>,
        query: Option<&str>,
        page: u32,
        customer: String,
    ) -> Result<Arc<Page>, ProviderError> {
        let provider = self.provider.clone().ok_or(ProviderError::Unavailable)?;
        let key = format!("{}\0{page}\0{customer}", query.unwrap_or("\0trending"));
        let query = query.map(str::to_string);
        let lookup = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending
                .entry(key.clone())
                .or_insert_with(|| {
                    let this = Arc::clone(self);
                    let key = key.clone();
                    let task = async move {
                        let result = match query {
                            Some(q) => provider.search(&q, page, &customer).await,
                            None => provider.trending(page, &customer).await,
                        };
                        this.pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&key);
                        result.map(Arc::new)
                    }
                    .boxed()
                    .shared();
                    // Finish (and leave the map) even if every caller goes away.
                    tokio::spawn(task.clone());
                    task
                })
                .clone()
        };
        lookup.await
    }

    /// Registers the media of `items` with the media store (nothing is fetched) and gives the app
    /// its GIFs, in the same order. A GIF whose media can't be registered is left out.
    async fn present(&self, media: &MediaStore, items: &[Item]) -> Vec<Gif> {
        let Some(provider) = self.provider.as_deref() else {
            return Vec::new();
        };
        let mut wanted: Vec<(&str, &str, u32, u32)> = Vec::new();
        for item in items {
            for medium in [&item.preview, &item.full] {
                if !wanted.iter().any(|(url, ..)| *url == medium.url) {
                    wanted.push((
                        &medium.url,
                        medium.content_type,
                        medium.width,
                        medium.height,
                    ));
                }
            }
        }
        let ids = media.register_streams(&wanted).await;
        let as_gif_media = |m: &Medium| -> Option<GifMedia> {
            Some(GifMedia {
                id: ids.get(m.url.as_str())?.clone(),
                width: m.width,
                height: m.height,
                content_type: m.content_type.to_string(),
            })
        };
        items
            .iter()
            .filter_map(|item| {
                Some(Gif {
                    id: item.id.clone(),
                    title: item.title.clone(),
                    url: provider.share_url(&item.id),
                    preview: as_gif_media(&item.preview)?,
                    full: as_gif_media(&item.full)?,
                })
            })
            .collect()
    }

    /// The embed a GIF's message shows: its MP4 as a looping, muted video, the provider named.
    async fn embed(&self, media: &MediaStore, item: &Item) -> Option<Embed> {
        let provider = self.provider.as_deref()?;
        let gif = self
            .present(media, std::slice::from_ref(item))
            .await
            .pop()?;
        Some(Embed {
            url: gif.url,
            kind: EmbedKind::Gifv,
            provider: EmbedProvider::known(provider.name(), provider.home()),
            title: Some(item.title.clone()).filter(|t| !t.is_empty()),
            video: Some(Media {
                id: gif.full.id,
                url: item.full.url.clone(),
                width: Some(gif.full.width),
                height: Some(gif.full.height),
                content_type: Some(gif.full.content_type),
                poster: None,
            }),
            ..Embed::default()
        })
    }

    /// What a link is to the unfurler: `None` if it isn't on a GIF provider's site; otherwise
    /// `Some` of the GIF it names on the configured provider, if any. A provider's site is never
    /// fetched as a page: its share links are read through the API, and anything else there (any
    /// of it while GIFs are off) shows nothing.
    fn share_link(&self, url: &url::Url) -> Option<Option<String>> {
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let on_site = [klipy::SITE, fake::SITE]
            .iter()
            .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
        on_site.then(|| self.provider.as_deref().and_then(|p| p.id_in(url)))
    }

    /// For the unfurler: `None` when `url` isn't a GIF provider's link (it is fetched as usual);
    /// otherwise the GIF's embed, if it shows one (`share_link`).
    pub async fn unfurl(&self, media: &MediaStore, url: &url::Url) -> Option<Option<Embed>> {
        let Some(id) = self.share_link(url)? else {
            return Some(None);
        };
        let provider = self.provider.as_deref()?;
        // Unreachable or gone, it shows nothing: the page is still never fetched.
        let item = match provider.items(&[id]).await {
            Ok(items) => items.into_iter().next(),
            Err(_) => None,
        };
        Some(match item {
            Some(item) => self.embed(media, &item).await,
            None => None,
        })
    }
}

impl Provider {
    /// The provider's home page, for the embed's provider line.
    fn home(&self) -> &'static str {
        match self {
            Self::Klipy(_) => "https://klipy.com",
            Self::Fake(_) => fake::HOME,
        }
    }
}

/// Serves a registered GIF medium (`embed_media.kind` = `stream`): from the provider, for this
/// request, with range requests passed along, capped in size, never kept.
pub async fn serve_media(
    state: &crate::AppState,
    row: &MediaRow,
    headers: &HeaderMap,
) -> AppResult<Response> {
    let not_found = || AppError::not_found("Media not found");
    let provider = state.gifs.provider().ok_or_else(not_found)?;
    let content_type = row
        .content_type
        .clone()
        .filter(|t| t.starts_with("image/") || t.starts_with("video/"))
        .ok_or_else(not_found)?;
    match provider.source(&row.url).ok_or_else(not_found)? {
        Source::Bytes(bytes) => Ok(routes::serve_bytes(bytes, &content_type, headers)),
        Source::Remote(url) => {
            let Provider::Klipy(klipy) = provider else {
                return Err(not_found());
            };
            routes::stream_remote(state, klipy, &url, &content_type, headers).await
        }
    }
}

/// HMAC-SHA-256 (RFC 2104).
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut block = [0u8; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn hmac_matches_rfc_4231() {
        assert_eq!(
            hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // A key longer than a block is hashed first (test case 6).
        assert_eq!(
            hex(&hmac_sha256(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn customer_ids_are_stable_and_not_the_user_id() {
        let gifs = Gifs::new(&GifConfig::default(), "server-secret").unwrap();
        let id = gifs.customer_id("5294da05-7242-4df7-b5f9-a7c876467b86");
        assert_eq!(id.len(), 32);
        assert_eq!(id, gifs.customer_id("5294da05-7242-4df7-b5f9-a7c876467b86"));
        assert_ne!(id, gifs.customer_id("872b95a8-d36f-4dac-8888-30d922d270ff"));
        assert!(!id.contains("5294da05"));
        let other_server = Gifs::new(&GifConfig::default(), "another-secret").unwrap();
        assert_ne!(
            id,
            other_server.customer_id("5294da05-7242-4df7-b5f9-a7c876467b86")
        );
    }

    #[test]
    fn a_providers_site_is_never_fetched_as_a_page() {
        let url = |s: &str| url::Url::parse(s).unwrap();
        let off = Gifs::new(&GifConfig::default(), "s").unwrap();
        assert_eq!(
            off.share_link(&url("https://klipy.com/gifs/hello-1")),
            Some(None)
        );
        assert_eq!(
            off.share_link(&url("https://static.klipy.com/x.gif")),
            Some(None)
        );
        assert_eq!(
            off.share_link(&url("https://example.com/gifs/hello-1")),
            None
        );
        let fake = GifConfig {
            provider: Some(ProviderKind::Fake),
            ..GifConfig::default()
        };
        let fake = Gifs::new(&fake, "s").unwrap();
        assert_eq!(
            fake.share_link(&url("https://gifs.invalid/gifs/wave-1")),
            Some(Some("wave-1".into()))
        );
        assert_eq!(
            fake.share_link(&url("https://gifs.invalid/about")),
            Some(None)
        );
        // Another provider's links show nothing either, and aren't fetched.
        assert_eq!(
            fake.share_link(&url("https://klipy.com/gifs/hello-1")),
            Some(None)
        );
        let klipy = GifConfig {
            provider: Some(ProviderKind::Klipy),
            api_key: Some("k".into()),
            ..GifConfig::default()
        };
        let klipy = Gifs::new(&klipy, "s").unwrap();
        assert_eq!(
            klipy.share_link(&url("https://www.klipy.com/gifs/hello-1")),
            Some(Some("hello-1".into()))
        );
        assert_eq!(
            klipy.share_link(&url("https://klipy.com/stickers/hello-1")),
            Some(None)
        );
    }

    #[test]
    fn content_filters_read_as_klipy_names_them() {
        for name in ["off", "low", "medium", "high"] {
            assert_eq!(ContentFilter::parse(name).unwrap().as_str(), name);
        }
        assert_eq!(ContentFilter::parse("HIGH"), Some(ContentFilter::High));
        assert_eq!(ContentFilter::parse("pg"), None);
    }
}
