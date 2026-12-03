//! Which links in a message get embeds. The client applies the same rules
//! (`src/components/chat/embeds/links.ts`), so a message looks the same before
//! and after the server's embeds arrive:
//!
//! - links in code (fenced or inline) and in a reply's quote line don't count;
//! - `<https://...>` shows the link without an embed;
//! - trailing punctuation isn't part of a link, nor is an unmatched `)`;
//! - each link once, at most five per message.

pub const MAX_EMBEDS: usize = 5;

/// The links to embed, in order.
pub fn message_links(content: &str) -> Vec<String> {
    let body = without_reply_quote(content);
    let prose = without_code(body);
    let mut links: Vec<String> = Vec::new();
    for link in find_links(&prose) {
        if link.suppressed || links.contains(&link.url) {
            continue;
        }
        links.push(link.url);
        if links.len() == MAX_EMBEDS {
            break;
        }
    }
    links
}

pub struct Link {
    pub url: String,
    /// Written as `<url>`.
    pub suppressed: bool,
}

/// Every http(s) link in `text`.
pub fn find_links(text: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let mut search = 0;
    while let Some(found) = next_scheme(&text[search..]) {
        let start = search + found;
        let end = start
            + text[start..]
                .find(|c: char| c.is_whitespace() || c == '<' || c == '>')
                .unwrap_or(text.len() - start);
        let raw = trim_link(&text[start..end]);
        search = start + raw.len().max(1);
        // "https://" alone isn't a link.
        let Ok(url) = url::Url::parse(raw) else {
            continue;
        };
        if url.host_str().is_none_or(str::is_empty) {
            continue;
        }
        let suppressed = text[..start].ends_with('<') && text[start + raw.len()..].starts_with('>');
        links.push(Link {
            url: raw.to_string(),
            suppressed,
        });
    }
    links
}

fn next_scheme(text: &str) -> Option<usize> {
    let http = text.find("http://");
    let https = text.find("https://");
    match (http, https) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// Drops trailing punctuation, and closing brackets that don't close one
/// opened inside the link (`(see https://a.example/x)`).
fn trim_link(raw: &str) -> &str {
    let mut link = raw;
    loop {
        let Some(last) = link.chars().last() else {
            return link;
        };
        let trim = match last {
            '.' | ',' | ':' | ';' | '!' | '?' | '"' | '\'' | '*' | '_' | '~' => true,
            ')' => link.matches('(').count() < link.matches(')').count(),
            ']' => link.matches('[').count() < link.matches(']').count(),
            _ => false,
        };
        if !trim {
            return link;
        }
        link = &link[..link.len() - last.len_utf8()];
    }
}

/// A reply starts with a one-line quote of the message it answers
/// (`> @name: text`); its links belong to that message.
fn without_reply_quote(content: &str) -> &str {
    let Some((first, rest)) = content.split_once('\n') else {
        return content;
    };
    let Some(quote) = first.strip_prefix("> ") else {
        return content;
    };
    let name = quote.strip_prefix('@').unwrap_or(quote);
    let name_len = name
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(name.len());
    if name_len > 0 && name[name_len..].starts_with(": ") {
        rest
    } else {
        content
    }
}

/// The text with fenced code blocks and inline code spans blanked out.
fn without_code(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(open) = rest.find("```") {
        out.push_str(&blank_inline_code(&rest[..open]));
        match rest[open + 3..].find("```") {
            Some(close) => {
                out.push(' ');
                rest = &rest[open + 3 + close + 3..];
            }
            None => {
                out.push_str(&blank_inline_code(&rest[open..]));
                rest = "";
            }
        }
    }
    out.push_str(&blank_inline_code(rest));
    out
}

fn blank_inline_code(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('`') {
        let after = &rest[open + 1..];
        match after.find(['`', '\n']) {
            Some(close) if after.as_bytes()[close] == b'`' && close > 0 => {
                out.push_str(&rest[..open]);
                out.push(' ');
                rest = &after[close + 1..];
            }
            _ => {
                out.push_str(&rest[..=open]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_links_in_prose() {
        assert_eq!(
            message_links("look https://a.example/x and http://b.example/y?z=1#f"),
            ["https://a.example/x", "http://b.example/y?z=1#f"]
        );
    }

    #[test]
    fn trims_punctuation_and_unbalanced_brackets() {
        assert_eq!(
            message_links("see https://a.example/x."),
            ["https://a.example/x"]
        );
        assert_eq!(
            message_links("(see https://a.example/x)"),
            ["https://a.example/x"]
        );
        assert_eq!(
            message_links("https://en.wikipedia.org/wiki/Rust_(programming_language)!"),
            ["https://en.wikipedia.org/wiki/Rust_(programming_language)"]
        );
        assert_eq!(
            message_links("\"https://a.example/q?x=1\","),
            ["https://a.example/q?x=1"]
        );
    }

    #[test]
    fn angle_brackets_suppress_the_embed() {
        assert!(message_links("<https://a.example/x>").is_empty());
        assert_eq!(
            message_links("<https://a.example/x> but https://b.example/y"),
            ["https://b.example/y"]
        );
        // Only a matched pair suppresses.
        assert_eq!(
            message_links("<https://a.example/x"),
            ["https://a.example/x"]
        );
    }

    #[test]
    fn ignores_code_and_reply_quotes() {
        assert!(message_links("`https://a.example/x`").is_empty());
        assert!(message_links("```\ncurl https://a.example/x\n```").is_empty());
        assert_eq!(
            message_links("```sh\ncurl https://a.example/x\n```\nthen https://b.example/y"),
            ["https://b.example/y"]
        );
        assert_eq!(
            message_links("> @tim: check https://a.example/x\nsure, also https://b.example/y"),
            ["https://b.example/y"]
        );
        // A quote that isn't a reply still counts.
        assert_eq!(
            message_links("> https://a.example/x\nok"),
            ["https://a.example/x"]
        );
    }

    #[test]
    fn each_link_once_and_at_most_five() {
        assert_eq!(
            message_links("https://a.example https://a.example"),
            ["https://a.example"]
        );
        let many: Vec<String> = (0..8).map(|i| format!("https://site{i}.example")).collect();
        assert_eq!(message_links(&many.join(" ")).len(), MAX_EMBEDS);
    }

    #[test]
    fn ignores_non_links() {
        assert!(message_links("https:// nothing").is_empty());
        assert!(message_links("ftp://a.example/file").is_empty());
        assert!(message_links("no links here").is_empty());
        assert!(message_links("javascript:alert(1)").is_empty());
    }
}
