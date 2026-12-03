//! Text and URLs taken from fetched pages. All of it is untrusted: entities are
//! decoded, markup is dropped, control and direction-override characters are
//! removed, and everything is capped, so what reaches a client is plain text.

/// Longest title, author or provider name kept.
pub const NAME_MAX: usize = 256;
/// Longest description kept for an ordinary page.
pub const DESCRIPTION_MAX: usize = 350;
/// Longest URL kept.
pub const URL_MAX: usize = 2048;

/// Plain text from page text: entities decoded, tags removed, whitespace
/// collapsed (newlines kept, at most two in a row, when `multiline`), and cut to
/// `max` characters with an ellipsis. `None` when nothing is left.
pub fn clean(raw: &str, max: usize, multiline: bool) -> Option<String> {
    let decoded = decode_entities(&strip_tags(raw));
    let mut out = String::with_capacity(decoded.len().min(max * 4));
    let mut pending_space = false;
    let mut newlines = 0;
    for c in decoded.chars() {
        if c == '\n' && multiline {
            pending_space = false;
            newlines += 1;
            continue;
        }
        if c.is_whitespace() {
            pending_space = true;
            continue;
        }
        if is_unsafe_char(c) {
            continue;
        }
        if !out.is_empty() {
            if newlines > 0 {
                out.push_str(if newlines > 1 { "\n\n" } else { "\n" });
            } else if pending_space {
                out.push(' ');
            }
        }
        newlines = 0;
        pending_space = false;
        out.push(c);
    }
    if out.is_empty() {
        return None;
    }
    Some(truncate(&out, max))
}

/// `text` cut to at most `max` characters, ending in an ellipsis when cut.
pub fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

/// Controls (other than whitespace), bidirectional overrides and isolates, and
/// zero-width characters that can disguise text.
fn is_unsafe_char(c: char) -> bool {
    (c.is_control() && !c.is_whitespace())
        || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200B}' | '\u{FEFF}' | '\u{FFFD}')
}

/// Tags of ordinary HTML markup, which some sites leave in descriptions.
const MARKUP_TAGS: &[&str] = &[
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "code",
    "div",
    "em",
    "font",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "iframe",
    "img",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "script",
    "small",
    "span",
    "strong",
    "style",
    "sub",
    "sup",
    "u",
    "ul",
];

/// Text with HTML markup tags (and comments) removed. Other angle brackets are
/// text ("a < b", "Vec<u8>") and stay.
fn strip_tags(raw: &str) -> String {
    if !raw.contains('<') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let name: String = after
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        let is_markup = after.starts_with("!--") || MARKUP_TAGS.contains(&name.as_str());
        match after.find('>').filter(|_| is_markup) {
            Some(end) => {
                // Block-level breaks read as line breaks.
                if matches!(name.as_str(), "br" | "p" | "div" | "li" | "blockquote") {
                    out.push('\n');
                }
                rest = &after[end + 1..];
            }
            None => {
                out.push('<');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// HTML character references: numeric ones and the named ones pages use in
/// titles and descriptions. Unknown names are left as written.
pub fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let end = rest[1..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '#'))
            .map(|i| i + 1);
        let (name, consumed) = match end {
            Some(end) if rest[end..].starts_with(';') => (&rest[1..end], end + 1),
            Some(end) => (&rest[1..end], end),
            None => (&rest[1..], rest.len()),
        };
        match decode_reference(name) {
            Some(c) => {
                out.push(c);
                rest = &rest[consumed..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode_reference(name: &str) -> Option<char> {
    if let Some(num) = name.strip_prefix('#') {
        let code = match num.strip_prefix(['x', 'X']) {
            Some(hex) => u32::from_str_radix(hex, 16).ok()?,
            None => num.parse().ok()?,
        };
        return char::from_u32(code).filter(|&c| c != '\0');
    }
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        "ndash" => '–',
        "mdash" => '—',
        "hellip" => '…',
        "lsquo" => '‘',
        "rsquo" => '’',
        "ldquo" => '“',
        "rdquo" => '”',
        "laquo" => '«',
        "raquo" => '»',
        "middot" => '·',
        "bull" => '•',
        "copy" => '©',
        "reg" => '®',
        "trade" => '™',
        "deg" => '°',
        "times" => '×',
        "eacute" => 'é',
        "egrave" => 'è',
        "aacute" => 'á',
        "agrave" => 'à',
        "oacute" => 'ó',
        "uuml" => 'ü',
        "ouml" => 'ö',
        "auml" => 'ä',
        "szlig" => 'ß',
        "ntilde" => 'ñ',
        "ccedil" => 'ç',
        "euro" => '€',
        "pound" => '£',
        _ => return None,
    })
}

/// A CSS hex color as `#rrggbb`, from `#rgb`, `#rrggbb` or `#rrggbbaa` (some
/// pages escape the `#`). `None` for anything else, including named colors.
pub fn color(raw: &str) -> Option<String> {
    let hex = raw.trim().trim_start_matches('\\').strip_prefix('#')?;
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let full = match hex.len() {
        3 => hex.chars().flat_map(|c| [c, c]).collect(),
        6 => hex.to_string(),
        8 => hex[..6].to_string(),
        _ => return None,
    };
    Some(format!("#{}", full.to_ascii_lowercase()))
}

/// An absolute http(s) URL from a page attribute, resolved against the page.
pub fn absolute_url(base: &url::Url, raw: &str) -> Option<url::Url> {
    let raw = decode_entities(raw.trim());
    if raw.is_empty() || raw.len() > URL_MAX {
        return None;
    }
    let url = base.join(&raw).ok()?;
    is_web_url(&url).then_some(url)
}

/// http(s), with a host and no credentials.
pub fn is_web_url(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str().len() <= URL_MAX
}

/// A positive pixel size from a page attribute.
pub fn dimension(raw: &str) -> Option<u32> {
    let n: u32 = raw.trim().trim_end_matches("px").parse().ok()?;
    (1..=20_000).contains(&n).then_some(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_markup_entities_and_spoofing_characters() {
        assert_eq!(
            clean(
                "  Tom &amp; <b>Jerry</b>&#39;s\n\n\n  show &#x2014; &hellip; ",
                100,
                false
            )
            .as_deref(),
            Some("Tom & Jerry's show — …")
        );
        assert_eq!(
            clean("line one\n\n\n\nline two\nthree", 100, true).as_deref(),
            Some("line one\n\nline two\nthree")
        );
        assert_eq!(
            clean("safe\u{202E}txt.exe\u{200B}\u{0007}", 100, false).as_deref(),
            Some("safetxt.exe")
        );
        assert_eq!(
            clean("<script>x</script>", 100, false).as_deref(),
            Some("x")
        );
        assert_eq!(clean("a < b", 100, false).as_deref(), Some("a < b"));
        assert_eq!(
            clean("Vec<u8> and <p>para</p>", 100, true).as_deref(),
            Some("Vec<u8> and\npara")
        );
        assert_eq!(clean("   ", 100, false), None);
        assert_eq!(
            clean("&amp;lt;b&amp;gt;", 100, false).as_deref(),
            Some("&lt;b&gt;")
        );
    }

    #[test]
    fn truncates_on_characters_with_an_ellipsis() {
        assert_eq!(truncate("abcdef", 6), "abcdef");
        assert_eq!(truncate("abcdefg", 6), "abcde…");
        assert_eq!(truncate("ééééééé", 4), "ééé…");
        assert_eq!(
            clean(&"word ".repeat(200), 20, false)
                .unwrap()
                .chars()
                .count(),
            20
        );
    }

    #[test]
    fn reads_only_hex_colors() {
        assert_eq!(color("#FF4500").as_deref(), Some("#ff4500"));
        assert_eq!(color("\\#FF4500").as_deref(), Some("#ff4500"));
        assert_eq!(color("#abc").as_deref(), Some("#aabbcc"));
        assert_eq!(color("#11223344").as_deref(), Some("#112233"));
        assert_eq!(color("red"), None);
        assert_eq!(color("#12345"), None);
        assert_eq!(color("#ggg"), None);
        assert_eq!(color("rgb(1,2,3)"), None);
    }

    #[test]
    fn resolves_only_web_urls() {
        let base = url::Url::parse("https://example.com/a/b").unwrap();
        assert_eq!(
            absolute_url(&base, "/img.png?a=1&amp;b=2")
                .unwrap()
                .as_str(),
            "https://example.com/img.png?a=1&b=2"
        );
        assert_eq!(
            absolute_url(&base, "//cdn.example.com/x.jpg")
                .unwrap()
                .as_str(),
            "https://cdn.example.com/x.jpg"
        );
        assert!(absolute_url(&base, "javascript:alert(1)").is_none());
        assert!(absolute_url(&base, "data:image/png;base64,AAAA").is_none());
        assert!(absolute_url(&base, "https://user:pass@example.com/").is_none());
        assert!(absolute_url(&base, "").is_none());
    }

    #[test]
    fn reads_dimensions() {
        assert_eq!(dimension("1200"), Some(1200));
        assert_eq!(dimension(" 630px "), Some(630));
        assert_eq!(dimension("0"), None);
        assert_eq!(dimension("-5"), None);
        assert_eq!(dimension("wide"), None);
    }
}
