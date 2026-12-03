//! Reddit refuses most servers (its JSON and oEmbed endpoints answer "blocked"),
//! so posts are read from vxReddit, which republishes a post's title, author,
//! subreddit, score and image as Open Graph tags.

use crate::embeds::build::host_is;
use crate::embeds::model::{Author, Embed, EmbedKind, Footer, Provider};

/// The vxReddit address for a Reddit post link.
pub fn mirror(url: &url::Url, base: &str) -> Option<url::Url> {
    let host = url.host_str()?;
    let path = if host_is(host, "redd.it") {
        let id = url.path_segments()?.find(|s| !s.is_empty())?;
        format!("/comments/{id}")
    } else if host_is(host, "reddit.com") {
        let path = url.path();
        if !(path.contains("/comments/") || path.contains("/s/")) {
            return None;
        }
        path.to_string()
    } else {
        return None;
    };
    url::Url::parse(&format!("{base}{path}")).ok()
}

/// Turns the mirror's page into a Reddit card. vxReddit puts
/// "u/name on r/sub - <score> | <comments>" in `og:site_name`.
pub fn adapt(mut embed: Embed, url: &str) -> Embed {
    let site = embed.provider.take().map(|p| p.name).unwrap_or_default();
    let (who, stats) = site.split_once(" - ").unwrap_or((site.as_str(), ""));
    let numbers: Vec<&str> = stats
        .split(|c: char| {
            !c.is_ascii_digit() && c != '.' && c != 'k' && c != 'K' && c != 'm' && c != 'M'
        })
        .filter(|s| s.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .collect();
    embed.url = url.to_string();
    embed.kind = if embed.kind == EmbedKind::Video {
        EmbedKind::Video
    } else {
        EmbedKind::Rich
    };
    embed.provider = Some(Provider {
        name: "Reddit".into(),
        url: Some("https://www.reddit.com".into()),
        icon: None,
    });
    if !who.trim().is_empty() && who.contains("r/") {
        embed.author = Some(Author {
            name: who.trim().to_string(),
            url: None,
            icon: None,
        });
    }
    if let [score, comments, ..] = numbers.as_slice() {
        let comments_word = if *comments == "1" {
            "comment"
        } else {
            "comments"
        };
        let points_word = if *score == "1" { "point" } else { "points" };
        embed.footer = Some(Footer {
            text: format!("{score} {points_word} · {comments} {comments_word}"),
            icon: None,
        });
    }
    embed.color = Some("#ff4500".into());
    embed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embeds::{build, html};

    #[test]
    fn mirrors_post_links_only() {
        let base = "https://vxreddit.com";
        let m = |u: &str| mirror(&url::Url::parse(u).unwrap(), base).map(String::from);
        assert_eq!(
            m("https://www.reddit.com/r/rust/comments/1d3w2ma/some_title/").as_deref(),
            Some("https://vxreddit.com/r/rust/comments/1d3w2ma/some_title/")
        );
        assert_eq!(
            m("https://old.reddit.com/r/rust/comments/abc/").as_deref(),
            Some("https://vxreddit.com/r/rust/comments/abc/")
        );
        assert_eq!(
            m("https://redd.it/1d3w2ma").as_deref(),
            Some("https://vxreddit.com/comments/1d3w2ma")
        );
        assert_eq!(
            m("https://www.reddit.com/r/rust/s/AbCdEf").as_deref(),
            Some("https://vxreddit.com/r/rust/s/AbCdEf")
        );
        assert_eq!(m("https://www.reddit.com/r/rust/"), None);
        assert_eq!(m("https://notreddit.com/r/a/comments/b"), None);
    }

    #[test]
    fn builds_a_post_card_from_the_mirror() {
        let page_url =
            url::Url::parse("https://vxreddit.com/r/Piratefolk/comments/1d3w2ma/").unwrap();
        let meta = html::parse(include_str!("../../../tests/fixtures/embeds/vxreddit.html"));
        let embed = adapt(
            build::from_page(&page_url, &meta, None).unwrap(),
            "https://www.reddit.com/r/Piratefolk/comments/1d3w2ma/",
        );
        assert_eq!(
            embed.url,
            "https://www.reddit.com/r/Piratefolk/comments/1d3w2ma/"
        );
        assert_eq!(embed.provider.unwrap().name, "Reddit");
        assert_eq!(
            embed.author.unwrap().name,
            "u/Temporary_Ad_328 on r/Piratefolk"
        );
        assert_eq!(embed.footer.unwrap().text, "11 points · 1 comment");
        assert_eq!(
            embed.title.as_deref(),
            Some("Next chapter leakes kaiju piece incoming \u{1F525}")
        );
        assert_eq!(embed.images[0].url, "https://i.redd.it/y6m6suoovh3d1.jpeg");
        assert_eq!(embed.color.as_deref(), Some("#ff4500"));
    }
}
