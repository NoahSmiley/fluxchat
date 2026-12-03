//! YouTube: the oEmbed endpoint for the title and channel (watch pages are
//! heavy and often sit behind a consent page), the thumbnail by id, and the
//! privacy-enhanced embed player.

use crate::embeds::build::{host_is, OEmbed};
use crate::embeds::model::{Author, Embed, EmbedKind, Player, PlayerKind, Provider};
use crate::embeds::text::{self, NAME_MAX};

pub struct Video {
    pub id: String,
    pub start: Option<u32>,
}

/// The video a YouTube link points at: watch pages, short links, Shorts, live
/// and embed URLs.
pub fn video(url: &url::Url) -> Option<Video> {
    let host = url.host_str()?;
    let mut segments = url.path_segments()?.filter(|s| !s.is_empty());
    let id = if host_is(host, "youtu.be") {
        segments.next()?.to_string()
    } else if host_is(host, "youtube.com") || host_is(host, "youtube-nocookie.com") {
        match segments.next()? {
            "watch" => url.query_pairs().find(|(k, _)| k == "v")?.1.into_owned(),
            "shorts" | "live" | "embed" | "v" => segments.next()?.to_string(),
            _ => return None,
        }
    } else {
        return None;
    };
    let valid = id.len() == 11
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return None;
    }
    let start = url
        .query_pairs()
        .find(|(k, _)| k == "t" || k == "start")
        .and_then(|(_, v)| seconds(&v))
        .filter(|&s| s > 0);
    Some(Video { id, start })
}

/// "90", "90s", "1m30s", "1h2m3s".
fn seconds(raw: &str) -> Option<u32> {
    if let Ok(n) = raw.parse() {
        return Some(n);
    }
    let mut total = 0u32;
    let mut number = String::new();
    for c in raw.chars() {
        if c.is_ascii_digit() {
            number.push(c);
            continue;
        }
        let n: u32 = number.parse().ok()?;
        number.clear();
        total += n * match c {
            'h' => 3600,
            'm' => 60,
            's' => 1,
            _ => return None,
        };
    }
    if !number.is_empty() {
        return None;
    }
    Some(total)
}

pub fn embed(url: &str, video: &Video, oembed: Option<&OEmbed>) -> Embed {
    let mut src = format!(
        "https://www.youtube-nocookie.com/embed/{}?autoplay=1&rel=0",
        video.id
    );
    if let Some(start) = video.start {
        src.push_str(&format!("&start={start}"));
    }
    let field = |pick: fn(&OEmbed) -> Option<&String>| oembed.and_then(pick).map(String::as_str);
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Video,
        provider: Some(Provider {
            name: "YouTube".into(),
            url: Some("https://www.youtube.com".into()),
            icon: None,
        }),
        author: field(|o| o.author_name.as_ref())
            .and_then(|n| text::clean(n, NAME_MAX, false))
            .map(|name| Author {
                name,
                url: field(|o| o.author_url.as_ref())
                    .and_then(|u| url::Url::parse(u).ok())
                    .filter(text::is_web_url)
                    .map(String::from),
                icon: None,
            }),
        title: field(|o| o.title.as_ref()).and_then(|t| text::clean(t, NAME_MAX, false)),
        color: Some("#ff0000".into()),
        player: Some(Player {
            kind: PlayerKind::Youtube,
            src,
            width: 1280,
            height: 720,
        }),
        ..Embed::default()
    }
}

/// Thumbnails to try, best first: `maxresdefault` is missing for some videos.
pub fn thumbnails(base: &str, id: &str) -> [(String, u32, u32); 2] {
    [
        (format!("{base}/{id}/maxresdefault.jpg"), 1280, 720),
        (format!("{base}/{id}/hqdefault.jpg"), 480, 360),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(url: &str) -> Option<(String, Option<u32>)> {
        video(&url::Url::parse(url).unwrap()).map(|v| (v.id, v.start))
    }

    #[test]
    fn finds_the_video_in_every_link_shape() {
        let id = "dQw4w9WgXcQ".to_string();
        assert_eq!(
            parse("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some((id.clone(), None))
        );
        assert_eq!(
            parse("https://youtube.com/watch?feature=share&v=dQw4w9WgXcQ&t=1m30s"),
            Some((id.clone(), Some(90)))
        );
        assert_eq!(
            parse("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42"),
            Some((id.clone(), Some(42)))
        );
        assert_eq!(
            parse("https://youtu.be/dQw4w9WgXcQ?t=1h2m3s"),
            Some((id.clone(), Some(3723)))
        );
        assert_eq!(
            parse("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
            Some((id.clone(), None))
        );
        assert_eq!(
            parse("https://www.youtube.com/live/dQw4w9WgXcQ?si=abc"),
            Some((id.clone(), None))
        );
        assert_eq!(
            parse("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"),
            Some((id, None))
        );
        assert_eq!(parse("https://www.youtube.com/@RickAstleyYT"), None);
        assert_eq!(parse("https://www.youtube.com/watch?v=short"), None);
        assert_eq!(parse("https://www.youtube.com/watch?v=dQw4w9WgXc%22"), None);
        assert_eq!(parse("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), None);
    }

    #[test]
    fn builds_a_video_embed_from_oembed() {
        let oembed: OEmbed = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/youtube_oembed.json"
        ))
        .unwrap();
        let video = Video {
            id: "dQw4w9WgXcQ".into(),
            start: Some(43),
        };
        let embed = embed("https://youtu.be/dQw4w9WgXcQ?t=43", &video, Some(&oembed));
        assert_eq!(embed.kind, EmbedKind::Video);
        assert_eq!(
            embed.title.as_deref(),
            Some("Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)")
        );
        let author = embed.author.unwrap();
        assert_eq!(author.name, "Rick Astley");
        assert_eq!(
            author.url.as_deref(),
            Some("https://www.youtube.com/@RickAstleyYT")
        );
        let player = embed.player.unwrap();
        assert_eq!(
            player.src,
            "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=43"
        );
        assert_eq!((player.width, player.height), (1280, 720));
        assert_eq!(embed.color.as_deref(), Some("#ff0000"));
    }
}
