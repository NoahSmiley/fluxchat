//! Links with a provider player: Spotify, Vimeo and SoundCloud. The player's
//! address is built here from the id in the link, on the provider's own embed
//! host; nothing from a fetched page becomes an iframe.

use crate::embeds::build::{host_is, OEmbed};
use crate::embeds::model::{Author, Embed, EmbedKind, Media, Player, PlayerKind, Provider};
use crate::embeds::text::{self, DESCRIPTION_MAX, NAME_MAX};

pub struct SpotifyItem {
    pub kind: String,
    pub id: String,
}

/// `open.spotify.com/{intl-xx/}{track|album|playlist|episode|show|artist}/{id}`.
pub fn spotify(url: &url::Url) -> Option<SpotifyItem> {
    if url.host_str()? != "open.spotify.com" {
        return None;
    }
    let mut segments = url.path_segments()?.filter(|s| !s.is_empty()).peekable();
    if segments.peek().is_some_and(|s| s.starts_with("intl-")) {
        segments.next();
    }
    let kind = segments.next()?;
    let id = segments.next()?;
    let known = ["track", "album", "playlist", "episode", "show", "artist"].contains(&kind);
    let id_ok = id.len() == 22 && id.chars().all(|c| c.is_ascii_alphanumeric());
    (known && id_ok).then(|| SpotifyItem {
        kind: kind.to_string(),
        id: id.to_string(),
    })
}

/// A Spotify card from the item's page (Open Graph), with Spotify's player:
/// compact for a single track or episode, taller for lists.
pub fn spotify_embed(mut embed: Embed, url: &str, item: &SpotifyItem) -> Embed {
    let height = if item.kind == "track" || item.kind == "episode" {
        80
    } else {
        352
    };
    embed.url = url.to_string();
    embed.kind = EmbedKind::Rich;
    embed.provider = Some(Provider {
        name: "Spotify".into(),
        url: Some("https://open.spotify.com".into()),
        icon: None,
    });
    // Spotify's cover art is square and reads best beside the text.
    if embed.thumbnail.is_none() && !embed.images.is_empty() {
        embed.thumbnail = Some(embed.images.remove(0));
    }
    embed.images.clear();
    embed.color = Some("#1db954".into());
    embed.player = Some(Player {
        kind: PlayerKind::Spotify,
        src: format!(
            "https://open.spotify.com/embed/{}/{}?utm_source=generator&theme=0",
            item.kind, item.id
        ),
        width: 456,
        height,
    });
    embed
}

/// `vimeo.com/{id}` and `player.vimeo.com/video/{id}`.
pub fn vimeo(url: &url::Url) -> Option<String> {
    let host = url.host_str()?;
    if !host_is(host, "vimeo.com") {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let id = match segments.as_slice() {
        ["video", id, ..] if host == "player.vimeo.com" => *id,
        ["channels", _, id, ..] => *id,
        [id, ..] if host != "player.vimeo.com" => *id,
        _ => return None,
    };
    (!id.is_empty() && id.len() <= 12 && id.chars().all(|c| c.is_ascii_digit()))
        .then(|| id.to_string())
}

pub fn vimeo_embed(url: &str, id: &str, oembed: &OEmbed) -> Embed {
    let (width, height) = match (oembed.width, oembed.height) {
        (Some(w), Some(h)) => (w, h),
        _ => (1280, 720),
    };
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Video,
        provider: Some(Provider {
            name: "Vimeo".into(),
            url: Some("https://vimeo.com".into()),
            icon: None,
        }),
        author: oembed_author(oembed),
        title: oembed
            .title
            .as_deref()
            .and_then(|t| text::clean(t, NAME_MAX, false)),
        description: oembed
            .description
            .as_deref()
            .and_then(|d| text::clean(d, DESCRIPTION_MAX, false)),
        color: Some("#17d5ff".into()),
        images: oembed_thumbnail(oembed).into_iter().collect(),
        player: Some(Player {
            kind: PlayerKind::Vimeo,
            src: format!("https://player.vimeo.com/video/{id}?autoplay=1&dnt=1"),
            width,
            height,
        }),
        ..Embed::default()
    }
}

/// `soundcloud.com/{artist}/{track or sets/name}`.
pub fn soundcloud(url: &url::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if host != "soundcloud.com" && host != "www.soundcloud.com" && host != "m.soundcloud.com" {
        return false;
    }
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let reserved = [
        "discover",
        "stream",
        "search",
        "you",
        "upload",
        "charts",
        "pages",
        "terms-of-use",
        "settings",
    ];
    segments.len() >= 2 && !reserved.contains(&segments[0])
}

pub fn soundcloud_embed(url: &url::Url, oembed: &OEmbed) -> Embed {
    let clean_url = format!("https://soundcloud.com{}", url.path());
    let encoded: String = url::form_urlencoded::byte_serialize(clean_url.as_bytes()).collect();
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Rich,
        provider: Some(Provider {
            name: "SoundCloud".into(),
            url: Some("https://soundcloud.com".into()),
            icon: None,
        }),
        author: oembed_author(oembed),
        title: oembed.title.as_deref().and_then(|t| text::clean(t, NAME_MAX, false)),
        description: oembed.description.as_deref().and_then(|d| text::clean(d, DESCRIPTION_MAX, false)),
        color: Some("#ff5500".into()),
        thumbnail: oembed_thumbnail(oembed),
        player: Some(Player {
            kind: PlayerKind::Soundcloud,
            src: format!(
                "https://w.soundcloud.com/player/?url={encoded}&auto_play=true&visual=false&show_comments=false&hide_related=true"
            ),
            width: 456,
            height: 166,
        }),
        ..Embed::default()
    }
}

fn oembed_author(oembed: &OEmbed) -> Option<Author> {
    Some(Author {
        name: text::clean(oembed.author_name.as_deref()?, NAME_MAX, false)?,
        url: oembed
            .author_url
            .as_deref()
            .and_then(|u| url::Url::parse(u).ok())
            .filter(text::is_web_url)
            .map(String::from),
        icon: None,
    })
}

fn oembed_thumbnail(oembed: &OEmbed) -> Option<Media> {
    let url = url::Url::parse(oembed.thumbnail_url.as_deref()?)
        .ok()
        .filter(text::is_web_url)?;
    Some(Media::at(
        url,
        oembed.thumbnail_width,
        oembed.thumbnail_height,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embeds::{build, html};

    fn u(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }

    #[test]
    fn finds_spotify_items() {
        let item = spotify(&u(
            "https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT?si=x",
        ))
        .unwrap();
        assert_eq!(
            (item.kind.as_str(), item.id.as_str()),
            ("track", "4cOdK2wGLETKBW3PvgPWqT")
        );
        assert!(spotify(&u(
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"
        ))
        .is_some());
        assert!(spotify(&u("https://open.spotify.com/user/someone")).is_none());
        assert!(spotify(&u("https://open.spotify.com/track/short")).is_none());
        assert!(spotify(&u("https://spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")).is_none());
    }

    #[test]
    fn builds_a_spotify_card_with_a_compact_player() {
        let page_url = u("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT");
        let meta = html::parse(include_str!("../../../tests/fixtures/embeds/spotify.html"));
        let item = spotify(&page_url).unwrap();
        let embed = spotify_embed(
            build::from_page(&page_url, &meta, None).unwrap(),
            page_url.as_str(),
            &item,
        );
        assert_eq!(embed.title.as_deref(), Some("Never Gonna Give You Up"));
        assert_eq!(
            embed.description.as_deref(),
            Some("Rick Astley · Whenever You Need Somebody · Song · 1987")
        );
        assert!(embed.images.is_empty());
        assert_eq!(embed.thumbnail.unwrap().width, Some(640));
        let player = embed.player.unwrap();
        assert_eq!(player.src, "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=generator&theme=0");
        assert_eq!(player.height, 80);
    }

    #[test]
    fn finds_vimeo_videos_and_builds_their_player() {
        assert_eq!(
            vimeo(&u("https://vimeo.com/76979871")).as_deref(),
            Some("76979871")
        );
        assert_eq!(
            vimeo(&u("https://player.vimeo.com/video/76979871?h=abc")).as_deref(),
            Some("76979871")
        );
        assert_eq!(
            vimeo(&u("https://vimeo.com/channels/staffpicks/76979871")).as_deref(),
            Some("76979871")
        );
        assert_eq!(vimeo(&u("https://vimeo.com/staff")), None);
        let oembed: OEmbed = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/vimeo_oembed.json"
        ))
        .unwrap();
        let embed = vimeo_embed("https://vimeo.com/76979871", "76979871", &oembed);
        assert_eq!(embed.kind, EmbedKind::Video);
        assert_eq!(
            embed.title.as_deref(),
            Some("The New Vimeo Player (You Know, For Videos)")
        );
        assert_eq!(
            embed.player.unwrap().src,
            "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1"
        );
        assert_eq!(embed.images.len(), 1);
    }

    #[test]
    fn soundcloud_player_points_at_the_clean_track_url() {
        assert!(soundcloud(&u("https://soundcloud.com/artist/track-name")));
        assert!(!soundcloud(&u("https://soundcloud.com/discover/sets")));
        assert!(!soundcloud(&u("https://soundcloud.com/artist")));
        let oembed = OEmbed {
            title: Some("Track".into()),
            author_name: Some("Artist".into()),
            ..OEmbed::default()
        };
        let embed = soundcloud_embed(
            &u("https://soundcloud.com/artist/track-name?si=tracking"),
            &oembed,
        );
        assert_eq!(
            embed.player.unwrap().src,
            "https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Ftrack-name&auto_play=true&visual=false&show_comments=false&hide_related=true"
        );
    }
}
