//! Posts on X (Twitter). X serves nothing useful to link previewers, so posts
//! are read from FxTwitter's public API, which returns the text, author, counts
//! and media of a post as JSON (no key needed).

use serde::Deserialize;

use super::compact_number;
use crate::embeds::build::host_is;
use crate::embeds::model::{Author, Embed, EmbedKind, Field, Footer, Media, Provider};
use crate::embeds::text::{self, NAME_MAX};

const TEXT_MAX: usize = 1000;
const QUOTE_MAX: usize = 300;

/// The post id and author handle in an x.com or twitter.com link (or one of
/// the "fixed" mirrors people paste).
pub fn status(url: &url::Url) -> Option<(String, String)> {
    let host = url.host_str()?;
    let known = [
        "x.com",
        "twitter.com",
        "fxtwitter.com",
        "vxtwitter.com",
        "fixupx.com",
        "fixvx.com",
        "nitter.net",
    ];
    if !known.iter().any(|d| host_is(host, d)) {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let at = segments
        .iter()
        .position(|s| *s == "status" || *s == "statuses")?;
    let id = segments.get(at + 1)?;
    if id.is_empty() || id.len() > 25 || !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let handle = if at > 0 { segments[at - 1] } else { "i" };
    let handle = if handle
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        handle
    } else {
        "i"
    };
    Some((handle.to_string(), id.to_string()))
}

#[derive(Deserialize)]
pub struct Response {
    pub tweet: Option<Post>,
}

#[derive(Deserialize)]
pub struct Post {
    pub url: Option<String>,
    #[serde(default)]
    pub text: String,
    pub author: PostAuthor,
    #[serde(default)]
    pub replies: Option<u64>,
    #[serde(default)]
    pub retweets: Option<u64>,
    #[serde(default)]
    pub likes: Option<u64>,
    pub created_timestamp: Option<i64>,
    pub media: Option<PostMedia>,
    pub quote: Option<Box<Post>>,
}

#[derive(Deserialize)]
pub struct PostAuthor {
    pub name: String,
    pub screen_name: String,
    pub avatar_url: Option<String>,
    pub url: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct PostMedia {
    #[serde(default)]
    pub photos: Vec<Photo>,
    #[serde(default)]
    pub videos: Vec<Video>,
}

#[derive(Deserialize)]
pub struct Photo {
    pub url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Deserialize)]
pub struct Video {
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

fn web_url(raw: &str) -> Option<String> {
    url::Url::parse(raw)
        .ok()
        .filter(text::is_web_url)
        .map(String::from)
}

pub fn embed(url: &str, post: &Post) -> Embed {
    let author = &post.author;
    let media = post.media.as_ref();
    let mut fields = Vec::new();
    for (name, count) in [
        ("Replies", post.replies),
        ("Reposts", post.retweets),
        ("Likes", post.likes),
    ] {
        if let Some(count) = count.filter(|&c| c > 0) {
            fields.push(Field::inline(name, compact_number(count)));
        }
    }
    if let Some(quote) = &post.quote {
        if let Some(quoted) = text::clean(&quote.text, QUOTE_MAX, true) {
            fields.push(Field {
                name: format!(
                    "Quoting {} (@{})",
                    quote.author.name, quote.author.screen_name
                ),
                value: quoted,
                inline: false,
            });
        }
    }
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Rich,
        provider: Some(Provider {
            name: "X".into(),
            url: Some("https://x.com".into()),
            icon: None,
        }),
        author: text::clean(
            &format!("{} (@{})", author.name, author.screen_name),
            NAME_MAX,
            false,
        )
        .map(|name| Author {
            name,
            url: author.url.as_deref().and_then(web_url),
            icon: author
                .avatar_url
                .as_deref()
                .and_then(web_url)
                .map(|u| Media::at(u, None, None)),
        }),
        description: text::clean(&post.text, TEXT_MAX, true),
        color: Some("#1d9bf0".into()),
        images: media
            .map(|m| {
                m.photos
                    .iter()
                    .take(4)
                    .filter_map(|p| Some(Media::at(web_url(&large(&p.url))?, p.width, p.height)))
                    .collect()
            })
            .unwrap_or_default(),
        video: media.and_then(|m| m.videos.first()).and_then(|v| {
            let mut video = Media::at(web_url(&v.url)?, v.width, v.height);
            video.content_type = Some("video/mp4".into());
            video.poster = v
                .thumbnail_url
                .as_deref()
                .and_then(web_url)
                .map(|u| Box::new(Media::at(u, v.width, v.height)));
            Some(video)
        }),
        fields,
        footer: Some(Footer {
            text: "X".into(),
            icon: None,
        }),
        timestamp: post
            .created_timestamp
            .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
            .map(|t| t.to_rfc3339()),
        ..Embed::default()
    }
}

/// Photos at a display size rather than the original upload, which can be huge.
fn large(url: &str) -> String {
    url.replace("name=orig", "name=large")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(url: &str) -> Option<(String, String)> {
        status(&url::Url::parse(url).unwrap())
    }

    #[test]
    fn finds_posts_on_every_mirror() {
        let want = Some(("elonmusk".to_string(), "1585341984679469056".to_string()));
        assert_eq!(
            parse("https://x.com/elonmusk/status/1585341984679469056"),
            want
        );
        assert_eq!(
            parse("https://twitter.com/elonmusk/status/1585341984679469056?s=20"),
            want
        );
        assert_eq!(
            parse("https://mobile.twitter.com/elonmusk/status/1585341984679469056/photo/1"),
            want
        );
        assert_eq!(
            parse("https://fxtwitter.com/elonmusk/status/1585341984679469056"),
            want
        );
        assert_eq!(
            parse("https://x.com/i/web/status/1585341984679469056").map(|p| p.1),
            want.map(|p| p.1)
        );
        assert_eq!(parse("https://x.com/elonmusk"), None);
        assert_eq!(parse("https://x.com/elonmusk/status/abc"), None);
        assert_eq!(parse("https://notx.com/a/status/1"), None);
    }

    #[test]
    fn builds_a_post_with_its_video() {
        let response: Response = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/fxtwitter_video.json"
        ))
        .unwrap();
        let embed = embed(
            "https://x.com/elonmusk/status/1585341984679469056",
            &response.tweet.unwrap(),
        );
        assert_eq!(embed.kind, EmbedKind::Rich);
        assert_eq!(embed.author.as_ref().unwrap().name, "Elon Musk (@elonmusk)");
        assert!(embed
            .author
            .unwrap()
            .icon
            .unwrap()
            .url
            .starts_with("https://pbs.twimg.com/profile_images/"));
        assert_eq!(
            embed.description.as_deref(),
            Some("Entering Twitter HQ – let that sink in!")
        );
        let video = embed.video.unwrap();
        assert!(video.url.starts_with("https://video.twimg.com/"));
        assert_eq!((video.width, video.height), (Some(1920), Some(1080)));
        assert!(video.poster.is_some());
        assert_eq!(
            embed
                .fields
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            ["Replies", "Reposts", "Likes"]
        );
        assert_eq!(
            embed.timestamp.as_deref(),
            Some("2022-10-26T18:45:58+00:00")
        );
    }

    #[test]
    fn builds_a_post_with_photos() {
        let response: Response = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/fxtwitter_photo.json"
        ))
        .unwrap();
        let embed = embed(
            "https://x.com/TheEllenShow/status/440322224407314432",
            &response.tweet.unwrap(),
        );
        assert_eq!(embed.images.len(), 1);
        assert_eq!(
            embed.images[0].url,
            "https://pbs.twimg.com/media/BhxWutnCEAAtEQ6.jpg?name=large"
        );
        assert_eq!(
            (embed.images[0].width, embed.images[0].height),
            (Some(1920), Some(1080))
        );
        assert!(embed.video.is_none());
        assert!(embed.description.unwrap().contains("Best photo ever."));
    }
}
