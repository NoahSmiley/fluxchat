//! The metadata of an HTML page: `<meta>`, `<link>` and `<title>`, read with a
//! small tag scanner rather than regexes, so attribute order, quoting and `>`
//! inside quoted values don't matter. Script and style bodies and comments are
//! skipped, so markup inside them is never mistaken for the page's own. Values
//! come back as written; `text` decodes them.

use super::text;

/// One structured Open Graph object (`og:image`, `og:video`) with the
/// properties that followed it.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct OgObject {
    pub url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub mime: Option<String>,
}

#[derive(Debug, Default)]
pub struct LinkTag {
    pub rel: Vec<String>,
    pub href: String,
    pub mime: Option<String>,
    pub sizes: Option<String>,
}

#[derive(Debug, Default)]
pub struct PageMeta {
    /// `(key, content)` for each `<meta>` with `property`, `name` or `itemprop`;
    /// keys are lowercase.
    pub metas: Vec<(String, String)>,
    pub links: Vec<LinkTag>,
    pub title: Option<String>,
    pub charset: Option<String>,
    /// The target of a `<meta http-equiv="refresh">`.
    pub refresh: Option<String>,
    pub og_images: Vec<OgObject>,
    pub og_videos: Vec<OgObject>,
}

impl PageMeta {
    /// The first non-empty value among `keys`, in order of preference.
    pub fn get(&self, keys: &[&str]) -> Option<&str> {
        keys.iter().find_map(|key| {
            self.metas
                .iter()
                .find(|(k, v)| k == key && !v.trim().is_empty())
                .map(|(_, v)| v.as_str())
        })
    }

    /// `<link>` tags whose `rel` includes `rel`.
    pub fn links_with<'a>(&'a self, rel: &'a str) -> impl Iterator<Item = &'a LinkTag> + 'a {
        self.links
            .iter()
            .filter(move |l| l.rel.iter().any(|r| r == rel))
    }

    pub fn is_empty(&self) -> bool {
        self.metas.is_empty() && self.title.is_none()
    }
}

/// Elements whose content is not markup.
const RAW_TEXT: &[&str] = &["script", "style", "textarea", "template", "svg"];

pub fn parse(html: &str) -> PageMeta {
    let mut meta = PageMeta::default();
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        rest = &rest[lt..];
        if rest.starts_with("<!--") {
            rest = rest.find("-->").map_or("", |end| &rest[end + 3..]);
            continue;
        }
        let Some((tag, after)) = read_tag(rest) else {
            rest = &rest[1..];
            continue;
        };
        rest = after;
        match tag.name.as_str() {
            "meta" => read_meta(&mut meta, &tag),
            "link" => read_link(&mut meta, &tag),
            "title" if meta.title.is_none() => {
                let end = find_ci(rest, "</title").unwrap_or(rest.len());
                meta.title = Some(rest[..end].to_string());
                rest = &rest[end..];
            }
            name if RAW_TEXT.contains(&name) && !tag.self_closing => {
                let close = format!("</{name}");
                rest = find_ci(rest, &close).map_or("", |end| &rest[end..]);
            }
            _ => {}
        }
    }
    meta
}

fn read_meta(meta: &mut PageMeta, tag: &Tag) {
    if let Some(charset) = tag.attr("charset") {
        meta.charset = Some(charset.trim().to_ascii_lowercase());
    }
    let content = tag.attr("content").unwrap_or_default().to_string();
    if let Some(equiv) = tag.attr("http-equiv") {
        let equiv = equiv.to_ascii_lowercase();
        if equiv == "refresh" {
            meta.refresh = refresh_target(&content);
        } else if equiv == "content-type" && meta.charset.is_none() {
            meta.charset = charset_of(&content);
        }
        return;
    }
    let Some(key) = tag
        .attr("property")
        .or_else(|| tag.attr("name"))
        .or_else(|| tag.attr("itemprop"))
    else {
        return;
    };
    let key = key.trim().to_ascii_lowercase();
    read_og_object(meta, &key, &content);
    meta.metas.push((key, content));
}

/// Groups `og:image` / `og:video` with the `:width`, `:height` and `:type`
/// properties that follow them.
fn read_og_object(meta: &mut PageMeta, key: &str, content: &str) {
    let (list, prop) = if let Some(prop) = key.strip_prefix("og:image") {
        (&mut meta.og_images, prop)
    } else if let Some(prop) = key.strip_prefix("og:video") {
        (&mut meta.og_videos, prop)
    } else {
        return;
    };
    let content = content.trim();
    match prop {
        "" | ":url" => {
            // `og:image:url` restates `og:image`.
            if !content.is_empty() && list.last().is_none_or(|o| o.url != content) {
                list.push(OgObject {
                    url: content.to_string(),
                    ..OgObject::default()
                });
            }
        }
        // The https address of the object just given.
        ":secure_url" => match list.last_mut() {
            Some(last) if content.starts_with("https://") => last.url = content.to_string(),
            Some(_) => {}
            None if !content.is_empty() => list.push(OgObject {
                url: content.to_string(),
                ..OgObject::default()
            }),
            None => {}
        },
        ":width" => {
            if let Some(last) = list.last_mut() {
                last.width = last.width.or(text::dimension(content));
            }
        }
        ":height" => {
            if let Some(last) = list.last_mut() {
                last.height = last.height.or(text::dimension(content));
            }
        }
        ":type" => {
            if let Some(last) = list.last_mut() {
                last.mime = Some(content.trim().to_ascii_lowercase());
            }
        }
        _ => {}
    }
}

fn read_link(meta: &mut PageMeta, tag: &Tag) {
    let Some(href) = tag.attr("href") else { return };
    meta.links.push(LinkTag {
        rel: tag
            .attr("rel")
            .unwrap_or_default()
            .split_ascii_whitespace()
            .map(str::to_ascii_lowercase)
            .collect(),
        href: href.to_string(),
        mime: tag.attr("type").map(|t| t.trim().to_ascii_lowercase()),
        sizes: tag.attr("sizes").map(str::to_string),
    });
}

/// `0;url=https://...` (quotes optional).
fn refresh_target(content: &str) -> Option<String> {
    let lower = content.to_ascii_lowercase();
    let at = lower.find("url=")?;
    let target = content[at + 4..].trim().trim_matches(['"', '\'']).trim();
    (!target.is_empty()).then(|| target.to_string())
}

/// The charset in a `Content-Type` value.
pub fn charset_of(content_type: &str) -> Option<String> {
    let lower = content_type.to_ascii_lowercase();
    let at = lower.find("charset=")?;
    let value = lower[at + 8..]
        .split(';')
        .next()?
        .trim()
        .trim_matches(['"', '\'']);
    (!value.is_empty()).then(|| value.to_string())
}

struct Tag {
    name: String,
    attrs: Vec<(String, String)>,
    self_closing: bool,
}

impl Tag {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// Reads the start or end tag at the start of `s` (which begins with `<`),
/// returning it and the text after it. End tags come back with an empty
/// attribute list and a leading `/` in the name.
fn read_tag(s: &str) -> Option<(Tag, &str)> {
    let bytes = s.as_bytes();
    let mut i = 1;
    let closing = bytes.get(i) == Some(&b'/');
    if closing {
        i += 1;
    }
    let name_start = i;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
    {
        i += 1;
    }
    if i == name_start || !bytes[name_start].is_ascii_alphabetic() {
        // Not a tag (`<!doctype>`, `< 3`): skip to its end if it has one.
        if bytes.get(1) == Some(&b'!') || bytes.get(1) == Some(&b'?') {
            let end = s.find('>')?;
            return Some((
                Tag {
                    name: String::new(),
                    attrs: Vec::new(),
                    self_closing: true,
                },
                &s[end + 1..],
            ));
        }
        return None;
    }
    let mut name = s[name_start..i].to_ascii_lowercase();
    if closing {
        name.insert(0, '/');
    }

    let mut attrs = Vec::new();
    let mut self_closing = false;
    loop {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            self_closing = bytes[i] == b'/';
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'>' {
            i += 1;
            break;
        }
        self_closing = false;
        let key_start = i;
        while i < bytes.len()
            && !matches!(bytes[i], b'=' | b'>' | b'/')
            && !bytes[i].is_ascii_whitespace()
        {
            i += 1;
        }
        let key = s[key_start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if bytes.get(i) == Some(&b'=') {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            match bytes.get(i) {
                Some(&q @ (b'"' | b'\'')) => {
                    let start = i + 1;
                    let end = s[start..].find(q as char).map(|e| start + e)?;
                    value = s[start..end].to_string();
                    i = end + 1;
                }
                Some(_) => {
                    let start = i;
                    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                        i += 1;
                    }
                    value = s[start..i].to_string();
                }
                None => return None,
            }
        }
        if !key.is_empty() {
            // Left encoded: text::clean and text::absolute_url decode exactly once.
            attrs.push((key, value));
        }
    }
    Some((
        Tag {
            name,
            attrs,
            self_closing,
        },
        &s[i..],
    ))
}

/// Case-insensitive ASCII search.
fn find_ci(haystack: &str, needle: &str) -> Option<usize> {
    let needle = needle.as_bytes();
    haystack
        .as_bytes()
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_meta_in_any_attribute_order_and_quoting() {
        let page = parse(
            r##"<!doctype html><html><head>
            <meta charset="utf-8">
            <meta property="og:title" content="Tom &amp; Jerry">
            <meta content='A "cat" > a mouse' property='og:description' />
            <meta name=twitter:card content=summary_large_image>
            <META NAME="Theme-Color" CONTENT="#112233">
            <title>Fallback &lt;title&gt;</title>
            </head><body></body></html>"##,
        );
        assert_eq!(page.get(&["og:title"]), Some("Tom &amp; Jerry"));
        assert_eq!(page.get(&["og:description"]), Some(r#"A "cat" > a mouse"#));
        assert_eq!(page.get(&["twitter:card"]), Some("summary_large_image"));
        assert_eq!(page.get(&["theme-color"]), Some("#112233"));
        assert_eq!(page.title.as_deref(), Some("Fallback &lt;title&gt;"));
        assert_eq!(page.charset.as_deref(), Some("utf-8"));
    }

    #[test]
    fn skips_scripts_and_comments() {
        let page = parse(
            r#"<head>
            <script>document.write('<meta property="og:title" content="from script">')</script>
            <!-- <meta property="og:title" content="from comment"> -->
            <style>a::after { content: "<title>styled</title>" }</style>
            <meta property="og:title" content="real">
            </head>"#,
        );
        assert_eq!(page.get(&["og:title"]), Some("real"));
        assert_eq!(page.title, None);
        assert_eq!(page.metas.len(), 1);
    }

    #[test]
    fn groups_structured_open_graph_properties() {
        let page = parse(
            r#"<meta property="og:image" content="http://a.example/1.png">
            <meta property="og:image:secure_url" content="https://a.example/1.png">
            <meta property="og:image:width" content="1200">
            <meta property="og:image:height" content="630">
            <meta property="og:image" content="https://a.example/2.gif">
            <meta property="og:image:type" content="image/gif">
            <meta property="og:video" content="https://a.example/v.mp4">
            <meta property="og:video:type" content="video/mp4">
            <meta property="og:video:width" content="496">
            <meta property="og:video:height" content="498">"#,
        );
        assert_eq!(
            page.og_images,
            vec![
                OgObject {
                    url: "https://a.example/1.png".into(),
                    width: Some(1200),
                    height: Some(630),
                    mime: None
                },
                OgObject {
                    url: "https://a.example/2.gif".into(),
                    width: None,
                    height: None,
                    mime: Some("image/gif".into())
                },
            ]
        );
        assert_eq!(page.og_videos[0].mime.as_deref(), Some("video/mp4"));
        assert_eq!(page.og_videos[0].width, Some(496));
    }

    #[test]
    fn reads_links_and_refresh() {
        let page = parse(
            r#"<link rel="alternate" type="application/json+oembed" href="https://x.example/oembed?url=a&amp;format=json">
            <link rel="shortcut icon" href="/favicon.ico" sizes="32x32">
            <meta http-equiv="refresh" content="0;url='https://x.example/next'">"#,
        );
        let oembed = page.links_with("alternate").next().unwrap();
        assert_eq!(oembed.mime.as_deref(), Some("application/json+oembed"));
        assert_eq!(
            oembed.href,
            "https://x.example/oembed?url=a&amp;format=json"
        );
        assert_eq!(page.links_with("icon").next().unwrap().href, "/favicon.ico");
        assert_eq!(page.refresh.as_deref(), Some("https://x.example/next"));
    }

    #[test]
    fn survives_broken_markup() {
        for html in [
            "<",
            "<meta",
            "<meta content=\"unterminated",
            "<<<>>>",
            "<title>no end",
            "<a href=x",
        ] {
            let _ = parse(html);
        }
        assert_eq!(parse("<title>no end").title.as_deref(), Some("no end"));
    }

    #[test]
    fn reads_charset_from_content_type() {
        assert_eq!(
            charset_of("text/html; charset=ISO-8859-1").as_deref(),
            Some("iso-8859-1")
        );
        assert_eq!(charset_of("text/html").as_deref(), None);
        let page =
            parse(r#"<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">"#);
        assert_eq!(page.charset.as_deref(), Some("windows-1252"));
    }
}
