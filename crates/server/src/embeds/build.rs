//! An embed from a page's metadata: Open Graph first, then Twitter Card tags,
//! then oEmbed, then plain HTML (`<title>`, `description`, `theme-color`, icons).

use serde::Deserialize;

use super::html::{OgObject, PageMeta};
use super::model::{Author, Embed, EmbedKind, Media, Provider};
use super::text::{self, DESCRIPTION_MAX, NAME_MAX};

/// The fields of an oEmbed response Flux uses. Its `html` is never used.
#[derive(Debug, Default, Deserialize)]
pub struct OEmbed {
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub title: Option<String>,
    pub author_name: Option<String>,
    pub author_url: Option<String>,
    pub provider_name: Option<String>,
    pub provider_url: Option<String>,
    pub thumbnail_url: Option<String>,
    #[serde(default, deserialize_with = "lenient_dimension")]
    pub thumbnail_width: Option<u32>,
    #[serde(default, deserialize_with = "lenient_dimension")]
    pub thumbnail_height: Option<u32>,
    /// A photo's address (`type: photo`).
    pub url: Option<String>,
    #[serde(default, deserialize_with = "lenient_dimension")]
    pub width: Option<u32>,
    #[serde(default, deserialize_with = "lenient_dimension")]
    pub height: Option<u32>,
    pub description: Option<String>,
}

/// oEmbed sizes arrive as numbers or strings ("100%" is dropped).
fn lenient_dimension<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Number(n) => n
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n > 0),
        serde_json::Value::String(s) => text::dimension(&s),
        _ => None,
    })
}

/// Sites whose links Discord-style clients show as looping GIF videos.
const GIF_SITES: &[&str] = &["tenor.com", "giphy.com", "imgur.com"];

/// Colors for sites that don't declare a `theme-color`.
const BRAND_COLORS: &[(&str, &str)] = &[
    ("youtube.com", "#ff0000"),
    ("youtu.be", "#ff0000"),
    ("twitch.tv", "#9146ff"),
    ("reddit.com", "#ff4500"),
    ("spotify.com", "#1db954"),
    ("soundcloud.com", "#ff5500"),
    ("vimeo.com", "#17d5ff"),
];

/// True when `host` is `domain` or a subdomain of it.
pub fn host_is(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|rest| rest.ends_with('.'))
}

pub fn brand_color(host: &str) -> Option<String> {
    BRAND_COLORS
        .iter()
        .find(|(domain, _)| host_is(host, domain))
        .map(|(_, color)| color.to_string())
}

/// The embed for a page at `page_url` (after redirects), with media still to
/// be fetched. `None` when the page says nothing worth showing.
pub fn from_page(page_url: &url::Url, meta: &PageMeta, oembed: Option<&OEmbed>) -> Option<Embed> {
    let host = page_url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches("www.")
        .to_string();
    let oembed_field =
        |pick: fn(&OEmbed) -> Option<&String>| oembed.and_then(pick).map(String::as_str);

    let title = meta
        .get(&["og:title", "twitter:title"])
        .or_else(|| oembed_field(|o| o.title.as_ref()))
        .or(meta.title.as_deref())
        .and_then(|t| text::clean(t, NAME_MAX, false));
    let description = meta
        .get(&["og:description", "twitter:description", "description"])
        .or_else(|| oembed_field(|o| o.description.as_ref()))
        .and_then(|d| text::clean(d, DESCRIPTION_MAX, false))
        // Some sites repeat the title as the description.
        .filter(|d| Some(d) != title.as_ref());

    let site_name = meta
        .get(&[
            "og:site_name",
            "application-name",
            "apple-mobile-web-app-title",
        ])
        .or_else(|| oembed_field(|o| o.provider_name.as_ref()))
        .and_then(|n| text::clean(n, NAME_MAX, false));
    let provider_url = oembed_field(|o| o.provider_url.as_ref())
        .and_then(|u| text::absolute_url(page_url, u))
        .map(String::from);
    let provider = Some(Provider {
        name: site_name.unwrap_or_else(|| host.clone()),
        url: provider_url,
        icon: icon(page_url, meta),
    });

    let author = oembed_field(|o| o.author_name.as_ref())
        .or_else(|| meta.get(&["author", "article:author", "twitter:creator"]))
        // `article:author` is often a profile URL, which isn't a name.
        .filter(|name| !name.contains("://"))
        .and_then(|name| text::clean(name, NAME_MAX, false))
        .map(|name| Author {
            name,
            url: oembed_field(|o| o.author_url.as_ref())
                .and_then(|u| text::absolute_url(page_url, u))
                .map(String::from),
            icon: None,
        });

    let color = meta
        .get(&["theme-color", "msapplication-tilecolor"])
        .and_then(text::color)
        .or_else(|| brand_color(&host));

    let mut images: Vec<Media> = meta
        .og_images
        .iter()
        .filter(|o| o.mime.as_deref().is_none_or(|m| m.starts_with("image/")))
        .filter_map(|o| object_media(page_url, o))
        .collect();
    if images.is_empty() {
        images.extend(
            meta.get(&["twitter:image", "twitter:image:src"])
                .and_then(|u| text::absolute_url(page_url, u))
                .map(|u| Media::at(u, None, None)),
        );
    }
    if let Some(o) = oembed {
        if o.kind.as_deref() == Some("photo") {
            if let Some(url) = o
                .url
                .as_deref()
                .and_then(|u| text::absolute_url(page_url, u))
            {
                images.insert(0, Media::at(url, o.width, o.height));
            }
        }
        if images.is_empty() {
            if let Some(url) = o
                .thumbnail_url
                .as_deref()
                .and_then(|u| text::absolute_url(page_url, u))
            {
                images.push(Media::at(url, o.thumbnail_width, o.thumbnail_height));
            }
        }
    }
    if images.is_empty() {
        images.extend(
            meta.links_with("image_src")
                .find_map(|l| text::absolute_url(page_url, &l.href))
                .map(|u| Media::at(u, None, None)),
        );
    }
    let image = images.into_iter().next();

    let playable = meta
        .og_videos
        .iter()
        .find(|v| v.mime.as_deref().is_some_and(is_playable_video) || looks_playable(&v.url))
        .and_then(|v| object_media(page_url, v).map(|m| (m, v.mime.clone())))
        .or_else(|| {
            let stream = meta.get(&["twitter:player:stream"])?;
            let mime = meta
                .get(&["twitter:player:stream:content_type"])
                .map(str::to_ascii_lowercase);
            if !mime.as_deref().is_some_and(is_playable_video) && !looks_playable(stream) {
                return None;
            }
            let width = meta
                .get(&["twitter:player:width"])
                .and_then(text::dimension);
            let height = meta
                .get(&["twitter:player:height"])
                .and_then(text::dimension);
            Some((
                Media::at(text::absolute_url(page_url, stream)?, width, height),
                mime,
            ))
        });

    let card = meta
        .get(&["twitter:card"])
        .unwrap_or_default()
        .to_ascii_lowercase();
    let og_type = meta
        .get(&["og:type"])
        .unwrap_or_default()
        .to_ascii_lowercase();
    let is_gif_site = GIF_SITES.iter().any(|d| host_is(&host, d));

    let mut embed = Embed {
        url: page_url.to_string(),
        kind: if og_type == "article" {
            EmbedKind::Article
        } else {
            EmbedKind::Link
        },
        provider,
        author,
        title,
        description,
        color,
        ..Embed::default()
    };

    if let (true, Some((mut video, mime))) = (is_gif_site, playable.clone()) {
        // A GIF page: the looping video alone.
        video.content_type = mime;
        embed.kind = EmbedKind::Gifv;
        embed.video = Some(video);
        return Some(embed);
    }

    let large = card == "summary_large_image"
        || card == "player"
        || oembed.is_some_and(|o| o.kind.as_deref() == Some("photo"));
    match (playable, image) {
        (Some((mut video, mime)), image) if og_type.starts_with("video") || card == "player" => {
            video.content_type = mime;
            video.poster = image.map(Box::new);
            embed.kind = EmbedKind::Video;
            embed.video = Some(video);
        }
        (_, Some(image)) if large => embed.images.push(image),
        (_, Some(image)) => embed.thumbnail = Some(image),
        (_, None) => {}
    }

    // Nothing but a name: not worth a card.
    if embed.description.is_none()
        && embed.images.is_empty()
        && embed.thumbnail.is_none()
        && embed.video.is_none()
    {
        let title_is_just_the_host = embed
            .title
            .as_deref()
            .is_none_or(|t| t.eq_ignore_ascii_case(&host));
        if title_is_just_the_host {
            return None;
        }
    }
    Some(embed)
}

fn object_media(page_url: &url::Url, object: &OgObject) -> Option<Media> {
    let url = text::absolute_url(page_url, &object.url)?;
    Some(Media::at(url, object.width, object.height))
}

pub fn is_playable_video(mime: &str) -> bool {
    matches!(mime, "video/mp4" | "video/webm" | "video/quicktime")
}

fn looks_playable(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    path.ends_with(".mp4") || path.ends_with(".webm") || path.ends_with(".mov")
}

/// The site's icon: a declared PNG or ICO, preferring ones around 32-64px.
fn icon(page_url: &url::Url, meta: &PageMeta) -> Option<Media> {
    let mut candidates: Vec<(i32, &str)> = meta
        .links
        .iter()
        .filter(|l| l.rel.iter().any(|r| r == "icon" || r == "apple-touch-icon"))
        .filter(|l| !l.href.ends_with(".svg") && l.mime.as_deref() != Some("image/svg+xml"))
        .map(|l| {
            let size: i32 = l
                .sizes
                .as_deref()
                .and_then(|s| s.split(['x', 'X']).next())
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(if l.rel.iter().any(|r| r == "apple-touch-icon") {
                    180
                } else {
                    32
                });
            ((size - 48).abs(), l.href.as_str())
        })
        .collect();
    candidates.sort_by_key(|(distance, _)| *distance);
    let href = candidates.first().map(|(_, href)| *href)?;
    Some(Media::at(text::absolute_url(page_url, href)?, None, None))
}

/// A `Link`/`Article` page's discovered oEmbed endpoint (JSON only).
pub fn oembed_endpoint(page_url: &url::Url, meta: &PageMeta) -> Option<url::Url> {
    meta.links_with("alternate")
        .find(|l| l.mime.as_deref() == Some("application/json+oembed"))
        .and_then(|l| text::absolute_url(page_url, &l.href))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embeds::html;

    fn page(url: &str, html: &str) -> Option<Embed> {
        from_page(&url::Url::parse(url).unwrap(), &html::parse(html), None)
    }

    #[test]
    fn article_with_a_large_image() {
        let embed = page(
            "https://news.example.com/2026/12/story",
            include_str!("../../tests/fixtures/embeds/article.html"),
        )
        .unwrap();
        assert_eq!(embed.kind, EmbedKind::Article);
        assert_eq!(embed.provider.as_ref().unwrap().name, "The Example Times");
        assert_eq!(
            embed.title.as_deref(),
            Some("Volunteers rebuild the old harbour bridge, plank by plank")
        );
        assert!(embed
            .description
            .as_deref()
            .unwrap()
            .starts_with("After two winters"));
        assert_eq!(embed.color.as_deref(), Some("#0a3d62"));
        assert_eq!(embed.author.as_ref().unwrap().name, "Ines Calder");
        assert_eq!(
            embed.images,
            vec![Media::at(
                "https://news.example.com/img/bridge-1200.jpg",
                Some(1200),
                Some(630)
            )]
        );
        assert!(embed.thumbnail.is_none());
        let icon = embed.provider.unwrap().icon.unwrap();
        assert_eq!(icon.url, "https://news.example.com/icons/icon-48.png");
    }

    #[test]
    fn summary_card_puts_the_image_beside_the_text() {
        let embed = page(
            "https://blog.example.org/post",
            include_str!("../../tests/fixtures/embeds/summary.html"),
        )
        .unwrap();
        assert_eq!(embed.kind, EmbedKind::Link);
        assert!(embed.images.is_empty());
        assert_eq!(
            embed.thumbnail.unwrap().url,
            "https://blog.example.org/avatar.png"
        );
        // No og:site_name: the host stands in.
        assert_eq!(embed.provider.unwrap().name, "blog.example.org");
        assert_eq!(
            embed.title.as_deref(),
            Some("Notes on shipping small things")
        );
    }

    #[test]
    fn plain_html_falls_back_to_title_and_description() {
        let embed = page(
            "http://old.example.net/",
            "<html><head><title> An   old  page </title><meta name=description content='Hand written &amp; still up.'></head></html>",
        )
        .unwrap();
        assert_eq!(embed.title.as_deref(), Some("An old page"));
        assert_eq!(
            embed.description.as_deref(),
            Some("Hand written & still up.")
        );
        assert!(embed.color.is_none());
    }

    #[test]
    fn nothing_to_say_is_no_embed() {
        assert!(page(
            "https://example.com/",
            "<html><head><title>example.com</title></head></html>"
        )
        .is_none());
        assert!(page("https://example.com/", "<html><body>hi</body></html>").is_none());
    }

    #[test]
    fn gif_sites_become_looping_videos() {
        let embed = page(
            "https://tenor.com/view/cat-typing-gif-123",
            include_str!("../../tests/fixtures/embeds/tenor.html"),
        )
        .unwrap();
        assert_eq!(embed.kind, EmbedKind::Gifv);
        let video = embed.video.unwrap();
        assert_eq!(
            video.url,
            "https://media.tenor.com/ilZ8QjtxK-UAAAPo/cat-cat-meme.mp4"
        );
        assert_eq!((video.width, video.height), (Some(496), Some(498)));
        assert_eq!(video.content_type.as_deref(), Some("video/mp4"));
    }

    #[test]
    fn video_pages_carry_a_poster() {
        let embed = page(
            "https://clips.example.tv/c/1",
            r#"<meta property="og:type" content="video.other">
            <meta property="og:title" content="A clip">
            <meta property="og:image" content="https://clips.example.tv/c/1.jpg">
            <meta property="og:video" content="https://cdn.example.tv/c/1.mp4">
            <meta property="og:video:width" content="1280"><meta property="og:video:height" content="720">"#,
        )
        .unwrap();
        assert_eq!(embed.kind, EmbedKind::Video);
        let video = embed.video.unwrap();
        assert_eq!(video.width, Some(1280));
        assert_eq!(
            video.poster.unwrap().url,
            "https://clips.example.tv/c/1.jpg"
        );
    }

    #[test]
    fn oembed_fills_in_and_photos_are_large() {
        let meta = html::parse("<title>Photo page</title>");
        let oembed: OEmbed = serde_json::from_str(include_str!(
            "../../tests/fixtures/embeds/oembed_photo.json"
        ))
        .unwrap();
        let embed = from_page(
            &url::Url::parse("https://photos.example.com/p/9").unwrap(),
            &meta,
            Some(&oembed),
        )
        .unwrap();
        assert_eq!(embed.title.as_deref(), Some("Harbour at dawn"));
        assert_eq!(embed.author.as_ref().unwrap().name, "Ines Calder");
        assert_eq!(
            embed.author.unwrap().url.as_deref(),
            Some("https://photos.example.com/ines")
        );
        assert_eq!(embed.provider.unwrap().name, "Example Photos");
        assert_eq!(
            embed.images[0],
            Media::at(
                "https://photos.example.com/full/9.jpg",
                Some(2048),
                Some(1365)
            )
        );
    }

    #[test]
    fn untrusted_text_is_cleaned_and_capped() {
        let long = "x".repeat(5000);
        let embed = page(
            "https://evil.example/",
            &format!(
                r#"<meta property="og:title" content="&lt;img src=x onerror=alert(1)&gt;{long}">
                <meta property="og:description" content="<script>alert(1)</script>hello">
                <meta name="theme-color" content="red;background:url(x)">
                <meta property="og:image" content="javascript:alert(1)">"#
            ),
        )
        .unwrap();
        let title = embed.title.unwrap();
        assert!(
            title.starts_with("<img src=x onerror=alert(1)>"),
            "kept as text, shown as text"
        );
        assert_eq!(title.chars().count(), NAME_MAX);
        assert_eq!(embed.description.as_deref(), Some("alert(1)hello"));
        assert!(embed.color.is_none());
        assert!(embed.images.is_empty() && embed.thumbnail.is_none());
    }

    #[test]
    fn matches_hosts_and_subdomains_only() {
        assert!(host_is("tenor.com", "tenor.com"));
        assert!(host_is("media.tenor.com", "tenor.com"));
        assert!(!host_is("nottenor.com", "tenor.com"));
        assert!(!host_is("tenor.com.evil.example", "tenor.com"));
    }
}
