use axum::{
    extract::{Query, State},
    http::header::USER_AGENT,
    Json,
};
use regex_lite::{Captures, Regex};
use serde::{Deserialize, Serialize};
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
        None => scrape(&state.http, &url).await.unwrap_or_default(),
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

/// Open Graph metadata from the start of the page. `None` if the page could not be fetched.
async fn scrape(http: &reqwest::Client, url: &str) -> Option<Metadata> {
    let mut response = http
        .get(url)
        .header(USER_AGENT, "Mozilla/5.0 (compatible; FluxBot/1.0)")
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .ok()?;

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
