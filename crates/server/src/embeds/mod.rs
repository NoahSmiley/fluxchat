//! Link embeds: what a link in a message shows. The unfurler fetches the link
//! (only on public networks, see `fetch`), reads the page's Open Graph, Twitter
//! Card, oEmbed and HTML metadata or a provider's API, proxies and measures its
//! images, and caches the result. Channel messages carry their embeds (sent over
//! the gateway when ready); DMs, which the server can't read, ask per link.

pub mod build;
pub mod fetch;
pub mod html;
pub mod media;
pub mod model;
pub mod providers;
pub mod resize;
pub mod text;
pub mod urls;

use futures::future::{BoxFuture, FutureExt, Shared};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use build::OEmbed;
use fetch::{read_capped, read_prefix, Fetcher, Request};
use media::{MediaStore, MAX_IMAGE_BYTES};
pub use model::Embed;
use model::{EmbedKind, Media};
pub use providers::Endpoints;
use providers::{github, players, reddit, twitter, youtube};

/// Only the start of a page is read; the metadata lives in `<head>`.
const MAX_PAGE_BYTES: usize = 1024 * 1024;
/// The longest a link may take to unfurl, media included.
const UNFURL_DEADLINE: Duration = Duration::from_secs(12);
/// How long a result is reused; failures are retried sooner.
const CACHE_TTL: chrono::TimeDelta = chrono::TimeDelta::hours(24);
const FAILURE_TTL: chrono::TimeDelta = chrono::TimeDelta::minutes(15);

type Pending = Shared<BoxFuture<'static, Option<Embed>>>;

pub struct Unfurler {
    db: SqlitePool,
    fetcher: Fetcher,
    pub media: MediaStore,
    endpoints: Endpoints,
    /// GIFs: their provider's share links are read through its API (crate::gifs).
    gifs: Arc<crate::gifs::Gifs>,
    /// Unfurls under way, so links posted together are fetched once.
    pending: Mutex<HashMap<String, Pending>>,
}

impl Unfurler {
    pub fn new(
        db: SqlitePool,
        media_dir: PathBuf,
        allow: Vec<SocketAddr>,
        endpoints: Endpoints,
        gifs: Arc<crate::gifs::Gifs>,
    ) -> Self {
        let fetcher = Fetcher::new(allow);
        Self {
            media: MediaStore::new(db.clone(), fetcher.clone(), media_dir),
            db,
            fetcher,
            endpoints,
            gifs,
            pending: Mutex::default(),
        }
    }

    pub fn fetcher(&self) -> &Fetcher {
        &self.fetcher
    }

    /// The embed for a link, from the cache when fresh. `None` when the link
    /// shows nothing (or isn't a web link).
    pub async fn unfurl(self: &Arc<Self>, link: &str) -> Option<Embed> {
        let url = url::Url::parse(link.trim()).ok().filter(text::is_web_url)?;
        let key = link.trim().to_string();
        if let Some(cached) = self.cached(&key).await {
            return cached;
        }
        let pending = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending
                .entry(key.clone())
                .or_insert_with(|| {
                    let this = Arc::clone(self);
                    let key = key.clone();
                    let task = async move {
                        let embed = tokio::time::timeout(UNFURL_DEADLINE, this.build(&key, &url))
                            .await
                            .ok()
                            .flatten();
                        this.store(&key, embed.as_ref()).await;
                        this.pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&key);
                        embed
                    }
                    .boxed()
                    .shared();
                    // Finish (and cache) even if every caller goes away.
                    tokio::spawn(task.clone());
                    task
                })
                .clone()
        };
        pending.await
    }

    /// Embeds for each link, in order, skipping links that show nothing.
    pub async fn unfurl_all(self: &Arc<Self>, links: &[String]) -> Vec<Embed> {
        futures::future::join_all(links.iter().map(|link| self.unfurl(link)))
            .await
            .into_iter()
            .flatten()
            .collect()
    }

    /// Caches `embed` as what `link` shows, as an unfurl would (a GIF's, as it is sent).
    pub async fn remember(&self, link: &str, embed: &Embed) {
        self.store(link.trim(), Some(embed)).await;
    }

    /// `Some(result)` when a fresh result is cached.
    async fn cached(&self, key: &str) -> Option<Option<Embed>> {
        let (data, fetched_at): (Option<String>, String) =
            sqlx::query_as("SELECT data, fetched_at FROM link_previews WHERE url = ?")
                .bind(key)
                .fetch_optional(&self.db)
                .await
                .ok()
                .flatten()?;
        // Rows from before embeds have no data: fetch again.
        let embed: Option<Embed> = serde_json::from_str(&data?).ok()?;
        let ttl = if embed.is_some() {
            CACHE_TTL
        } else {
            FAILURE_TTL
        };
        let fetched = chrono::DateTime::parse_from_rfc3339(&fetched_at).ok()?;
        (chrono::Utc::now().signed_duration_since(fetched) < ttl).then_some(embed)
    }

    async fn store(&self, key: &str, embed: Option<&Embed>) {
        let Ok(data) = serde_json::to_string(&embed) else {
            return;
        };
        let domain = url::Url::parse(key)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string));
        let stored = sqlx::query(
            "INSERT OR REPLACE INTO link_previews (url, title, description, image, domain, fetched_at, data)
             VALUES (?, ?, ?, NULL, ?, ?, ?)",
        )
        .bind(key)
        .bind(embed.and_then(|e| e.title.as_deref()))
        .bind(embed.and_then(|e| e.description.as_deref()))
        .bind(domain)
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(data)
        .execute(&self.db)
        .await;
        if let Err(e) = stored {
            tracing::warn!("Caching the embed for {key}: {e}");
        }
    }

    async fn build(&self, link: &str, url: &url::Url) -> Option<Embed> {
        // A GIF provider's links: read through its API, its pages never fetched.
        let draft = match self.gifs.unfurl(&self.media, url).await {
            Some(gif) => gif?,
            None => match self.provider(link, url).await {
                Some(embed) => embed,
                None => self.generic(url).await?,
            },
        };
        let mut embed = self.resolve_media(draft).await?;
        embed.url = link.to_string();
        Some(embed)
    }

    /// A provider-specific embed, or `None` to read the page as usual.
    async fn provider(&self, link: &str, url: &url::Url) -> Option<Embed> {
        let ep = &self.endpoints;
        if let Some(video) = youtube::video(url) {
            let oembed: Option<OEmbed> = self
                .fetcher
                .json(&with_query(
                    &ep.youtube_oembed,
                    &[("url", link), ("format", "json")],
                )?)
                .await;
            let mut embed = youtube::embed(link, &video, oembed.as_ref());
            // The largest thumbnail the video has.
            for (thumb, w, h) in youtube::thumbnails(&ep.youtube_thumbnails, &video.id) {
                if let Some(media) = self.media.image(&Media::at(thumb, Some(w), Some(h))).await {
                    embed.images = vec![media];
                    break;
                }
            }
            return (oembed.is_some() || !embed.images.is_empty()).then_some(embed);
        }
        if let Some((handle, id)) = twitter::status(url) {
            let api = url::Url::parse(&format!("{}/{handle}/status/{id}", ep.fxtwitter)).ok()?;
            let response: twitter::Response = self.fetcher.json(&api).await?;
            return Some(twitter::embed(link, &response.tweet?));
        }
        if let Some(target) = github::target(url) {
            return match target {
                github::Target::Repo { owner, repo } => {
                    let api =
                        url::Url::parse(&format!("{}/repos/{owner}/{repo}", ep.github_api)).ok()?;
                    let repo: github::Repo = self.fetcher.json(&api).await?;
                    Some(github::repo_embed(link, &repo))
                }
                github::Target::Issue {
                    owner,
                    repo,
                    number,
                } => {
                    let api = url::Url::parse(&format!(
                        "{}/repos/{owner}/{repo}/issues/{number}",
                        ep.github_api
                    ))
                    .ok()?;
                    let issue: github::Issue = self.fetcher.json(&api).await?;
                    Some(github::issue_embed(link, &owner, &repo, &issue))
                }
            };
        }
        if let Some(mirror) = reddit::mirror(url, &ep.vxreddit) {
            let embed = self.generic(&mirror).await?;
            return Some(reddit::adapt(embed, link));
        }
        if let Some(item) = players::spotify(url) {
            let embed = self.generic(url).await?;
            return Some(players::spotify_embed(embed, link, &item));
        }
        if let Some(id) = players::vimeo(url) {
            let oembed: OEmbed = self
                .fetcher
                // At 1280 wide, the thumbnail is the full-size still.
                .json(&with_query(
                    &ep.vimeo_oembed,
                    &[("url", link), ("width", "1280")],
                )?)
                .await?;
            return Some(players::vimeo_embed(link, &id, &oembed));
        }
        if players::soundcloud(url) {
            let query = [("format", "json"), ("url", link)];
            let oembed: OEmbed = self
                .fetcher
                .json(&with_query(&ep.soundcloud_oembed, &query)?)
                .await?;
            return Some(players::soundcloud_embed(url, &oembed));
        }
        None
    }

    /// Any other link: a page, an image or a video.
    async fn generic(&self, url: &url::Url) -> Option<Embed> {
        let fetched = self.fetcher.get(url, &Request::page()).await?;
        if !fetched.response.status().is_success() {
            return None;
        }
        let mime = content_type(&fetched.response);

        if mime.starts_with("image/") {
            let bytes = read_capped(fetched.response, MAX_IMAGE_BYTES).await?;
            let image = self.media.store_image(fetched.url.as_str(), &bytes).await?;
            return Some(Embed {
                kind: EmbedKind::Image,
                images: vec![image],
                ..Embed::default()
            });
        }
        if build::is_playable_video(&mime) {
            let probe = read_prefix(fetched.response, 256 * 1024).await;
            let mut video = Media::at(fetched.url.as_str(), None, None);
            video.content_type = Some(mime);
            let video = self.media.video(&video, Some(&probe)).await?;
            return Some(Embed {
                kind: EmbedKind::Video,
                video: Some(video),
                ..Embed::default()
            });
        }
        if !mime.is_empty() && !mime.contains("html") {
            return None;
        }

        let mut page_url = fetched.url;
        let mut meta = self.read_page(fetched.response).await;
        // A page that only redirects with `<meta http-equiv="refresh">`: follow it
        // once, checked like any other hop.
        if meta.get(&["og:title", "twitter:title"]).is_none() {
            if let Some(target) = meta
                .refresh
                .as_deref()
                .and_then(|t| text::absolute_url(&page_url, t))
            {
                if let Some(next) = self.fetcher.get(&target, &Request::page()).await {
                    if next.response.status().is_success()
                        && content_type(&next.response).contains("html")
                    {
                        page_url = next.url;
                        meta = self.read_page(next.response).await;
                    }
                }
            }
        }

        let oembed = match build::oembed_endpoint(&page_url, &meta) {
            Some(endpoint) => self.fetcher.json::<OEmbed>(&endpoint).await,
            None => None,
        };
        build::from_page(&page_url, &meta, oembed.as_ref())
    }

    async fn read_page(&self, response: reqwest::Response) -> html::PageMeta {
        let declared = html::charset_of(&content_type_header(&response));
        let bytes = read_prefix(response, MAX_PAGE_BYTES).await;
        let ascii = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).into_owned();
        let charset = declared.or_else(|| html::parse(&ascii).charset);
        let encoding = charset
            .and_then(|c| encoding_rs::Encoding::for_label(c.as_bytes()))
            .unwrap_or(encoding_rs::UTF_8);
        let (page, _, _) = encoding.decode(&bytes);
        html::parse(&page)
    }

    /// Fetches and measures the embed's images (dropping any that fail) and
    /// registers its video. An image link whose image fails shows nothing.
    async fn resolve_media(&self, mut embed: Embed) -> Option<Embed> {
        let store = &self.media;
        let image = |m: Option<Media>| async move {
            match m {
                Some(m) => store.image(&m).await,
                None => None,
            }
        };
        let images = futures::future::join_all(embed.images.iter().map(|m| store.image(m)));
        let video = async {
            let mut video = store.video(&embed.video.take()?, None).await?;
            video.poster = image(video.poster.take().map(|p| *p)).await.map(Box::new);
            Some(video)
        };
        let (images, video, thumbnail, author_icon, provider_icon, footer_icon) = tokio::join!(
            images,
            video,
            image(embed.thumbnail.take()),
            image(embed.author.as_mut().and_then(|a| a.icon.take())),
            image(embed.provider.as_mut().and_then(|p| p.icon.take())),
            image(embed.footer.as_mut().and_then(|f| f.icon.take())),
        );
        embed.images = images.into_iter().flatten().collect();
        embed.video = video;
        embed.thumbnail = thumbnail;
        if let Some(author) = embed.author.as_mut() {
            author.icon = author_icon;
        }
        if let Some(provider) = embed.provider.as_mut() {
            provider.icon = provider_icon;
        }
        if let Some(footer) = embed.footer.as_mut() {
            footer.icon = footer_icon;
        }
        let lost_its_media = match embed.kind {
            EmbedKind::Image => embed.images.is_empty(),
            EmbedKind::Gifv => embed.video.is_none(),
            _ => false,
        };
        (!lost_its_media && !embed.is_empty()).then_some(embed)
    }
}

fn content_type_header(response: &reqwest::Response) -> String {
    response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// The MIME type alone, lowercase.
fn content_type(response: &reqwest::Response) -> String {
    content_type_header(response)
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn with_query(base: &str, pairs: &[(&str, &str)]) -> Option<url::Url> {
    url::Url::parse_with_params(base, pairs).ok()
}
