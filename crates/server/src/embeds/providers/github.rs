//! GitHub repositories, issues and pull requests, as cards from the public REST
//! API (no key; 60 requests an hour per server, which the cache keeps well
//! under). When the API refuses, the page's Open Graph tags are used instead.

use serde::Deserialize;

use super::compact_number;
use crate::embeds::build::host_is;
use crate::embeds::model::{Author, Embed, EmbedKind, Field, Media, Provider};
use crate::embeds::text::{self, NAME_MAX};

const BODY_MAX: usize = 300;

/// First path segments that are GitHub's own pages, not owners.
const RESERVED: &[&str] = &[
    "about",
    "account",
    "apps",
    "blog",
    "codespaces",
    "collections",
    "contact",
    "customer-stories",
    "enterprise",
    "explore",
    "features",
    "issues",
    "login",
    "logout",
    "marketplace",
    "new",
    "notifications",
    "orgs",
    "organizations",
    "pricing",
    "pulls",
    "readme",
    "search",
    "security",
    "settings",
    "signup",
    "site",
    "sponsors",
    "team",
    "topics",
    "trending",
    "users",
    "models",
];

#[derive(Debug, PartialEq)]
pub enum Target {
    Repo {
        owner: String,
        repo: String,
    },
    Issue {
        owner: String,
        repo: String,
        number: u64,
    },
}

pub fn target(url: &url::Url) -> Option<Target> {
    if !host_is(url.host_str()?, "github.com") || url.host_str()? == "gist.github.com" {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let name_ok = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    let (owner, repo) = match segments.as_slice() {
        [owner, repo, ..] if name_ok(owner) && name_ok(repo) && !RESERVED.contains(owner) => {
            (owner.to_string(), repo.trim_end_matches(".git").to_string())
        }
        _ => return None,
    };
    match segments.get(2..4) {
        None if segments.len() == 2 => Some(Target::Repo { owner, repo }),
        Some([kind, number]) if *kind == "issues" || *kind == "pull" => {
            let number = number.parse().ok()?;
            Some(Target::Issue {
                owner,
                repo,
                number,
            })
        }
        _ => None,
    }
}

#[derive(Deserialize)]
pub struct User {
    pub login: String,
    pub avatar_url: Option<String>,
    pub html_url: Option<String>,
}

#[derive(Deserialize)]
pub struct Repo {
    pub full_name: String,
    pub description: Option<String>,
    pub html_url: String,
    pub owner: User,
    #[serde(default)]
    pub stargazers_count: u64,
    #[serde(default)]
    pub forks_count: u64,
    pub language: Option<String>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Deserialize)]
pub struct Label {
    pub name: String,
}

#[derive(Deserialize)]
pub struct PullInfo {
    pub merged_at: Option<String>,
}

#[derive(Deserialize)]
pub struct Issue {
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    pub state: String,
    pub state_reason: Option<String>,
    pub user: User,
    #[serde(default)]
    pub labels: Vec<Label>,
    #[serde(default)]
    pub comments: u64,
    pub created_at: Option<String>,
    pub pull_request: Option<PullInfo>,
    #[serde(default)]
    pub draft: bool,
}

fn provider() -> Option<Provider> {
    Some(Provider {
        name: "GitHub".into(),
        url: Some("https://github.com".into()),
        icon: None,
    })
}

fn author(user: &User) -> Option<Author> {
    Some(Author {
        name: text::clean(&user.login, NAME_MAX, false)?,
        url: user
            .html_url
            .as_deref()
            .and_then(|u| url::Url::parse(u).ok())
            .filter(text::is_web_url)
            .map(String::from),
        icon: user
            .avatar_url
            .as_deref()
            .and_then(|u| url::Url::parse(u).ok())
            .filter(text::is_web_url)
            .map(|u| Media::at(u, None, None)),
    })
}

pub fn repo_embed(url: &str, repo: &Repo) -> Embed {
    let mut fields = vec![Field::inline(
        "Stars",
        compact_number(repo.stargazers_count),
    )];
    fields.push(Field::inline("Forks", compact_number(repo.forks_count)));
    if let Some(language) = repo
        .language
        .as_deref()
        .and_then(|l| text::clean(l, 64, false))
    {
        fields.push(Field::inline("Language", language));
    }
    if repo.archived {
        fields.push(Field::inline("Status", "Archived"));
    }
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Rich,
        provider: provider(),
        author: author(&repo.owner),
        title: text::clean(&repo.full_name, NAME_MAX, false),
        description: repo
            .description
            .as_deref()
            .and_then(|d| text::clean(d, BODY_MAX, false)),
        fields,
        ..Embed::default()
    }
}

pub fn issue_embed(url: &str, owner: &str, repo: &str, issue: &Issue) -> Embed {
    let is_pull = issue.pull_request.is_some();
    let merged = issue
        .pull_request
        .as_ref()
        .is_some_and(|p| p.merged_at.is_some());
    // GitHub's own state colors.
    let (state, color) = match (issue.state.as_str(), is_pull) {
        ("open", true) if issue.draft => ("Draft", "#6e7781"),
        ("open", _) => ("Open", "#1f883d"),
        (_, true) if merged => ("Merged", "#8250df"),
        (_, true) => ("Closed", "#cf222e"),
        _ if issue.state_reason.as_deref() == Some("not_planned") => {
            ("Closed as not planned", "#6e7781")
        }
        _ => ("Closed", "#8250df"),
    };
    let mut fields = vec![
        Field::inline(if is_pull { "Pull request" } else { "Issue" }, state),
        Field::inline("Repository", format!("{owner}/{repo}")),
    ];
    if issue.comments > 0 {
        fields.push(Field::inline("Comments", compact_number(issue.comments)));
    }
    let labels: Vec<&str> = issue
        .labels
        .iter()
        .take(5)
        .map(|l| l.name.as_str())
        .collect();
    if !labels.is_empty() {
        if let Some(labels) = text::clean(&labels.join(", "), 200, false) {
            fields.push(Field::inline("Labels", labels));
        }
    }
    Embed {
        url: url.to_string(),
        kind: EmbedKind::Rich,
        provider: provider(),
        author: author(&issue.user),
        title: text::clean(
            &format!("#{} {}", issue.number, issue.title),
            NAME_MAX,
            false,
        ),
        description: issue
            .body
            .as_deref()
            .and_then(|b| text::clean(&plain_markdown(b), BODY_MAX, true)),
        color: Some(color.into()),
        fields,
        timestamp: issue
            .created_at
            .clone()
            .filter(|t| chrono::DateTime::parse_from_rfc3339(t).is_ok()),
        ..Embed::default()
    }
}

/// Markdown read as plain text: comments, images, HTML and markup characters
/// dropped, links reduced to their text.
fn plain_markdown(md: &str) -> String {
    let mut out = String::with_capacity(md.len());
    let mut rest = md;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        rest = rest[start..]
            .find("-->")
            .map_or("", |end| &rest[start + end + 3..]);
    }
    out.push_str(rest);
    let mut text = String::with_capacity(out.len());
    let mut in_fence = false;
    for line in out.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let line = trimmed.trim_start_matches(['#', '>']).trim_start();
        let line = line
            .strip_prefix("- [ ] ")
            .or_else(|| line.strip_prefix("- [x] "))
            .unwrap_or(line);
        let line = links_to_text(line);
        // An excerpt: no blank lines.
        if !line.trim().is_empty() {
            text.push_str(&line);
            text.push('\n');
        }
    }
    text.replace("**", "").replace("__", "").replace('`', "")
}

/// `![alt](src)` removed, `[text](href)` reduced to `text`.
fn links_to_text(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(open) = rest.find('[') {
        let image = open > 0 && rest.as_bytes()[open - 1] == b'!';
        let close = rest[open..].find("](").map(|i| open + i);
        let end = close.and_then(|c| rest[c..].find(')').map(|i| c + i));
        match (close, end) {
            (Some(close), Some(end)) => {
                out.push_str(&rest[..if image { open - 1 } else { open }]);
                if !image {
                    out.push_str(&rest[open + 1..close]);
                }
                rest = &rest[end + 1..];
            }
            _ => {
                out.push_str(&rest[..=open]);
                rest = &rest[open + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(url: &str) -> Option<Target> {
        target(&url::Url::parse(url).unwrap())
    }

    #[test]
    fn finds_repos_issues_and_pulls() {
        let repo = |o: &str, r: &str| Target::Repo {
            owner: o.into(),
            repo: r.into(),
        };
        assert_eq!(
            parse("https://github.com/tauri-apps/tauri"),
            Some(repo("tauri-apps", "tauri"))
        );
        assert_eq!(
            parse("https://github.com/tauri-apps/tauri.git"),
            Some(repo("tauri-apps", "tauri"))
        );
        assert_eq!(
            parse("https://github.com/tauri-apps/tauri/pull/16718/files"),
            Some(Target::Issue {
                owner: "tauri-apps".into(),
                repo: "tauri".into(),
                number: 16718
            })
        );
        assert_eq!(
            parse("https://www.github.com/rust-lang/rust/issues/44265#issuecomment-1"),
            Some(Target::Issue {
                owner: "rust-lang".into(),
                repo: "rust".into(),
                number: 44265
            })
        );
        assert_eq!(
            parse("https://github.com/tauri-apps/tauri/tree/dev/crates"),
            None
        );
        assert_eq!(parse("https://github.com/settings/profile"), None);
        assert_eq!(parse("https://github.com/tauri-apps"), None);
        assert_eq!(parse("https://gist.github.com/someone/abc123"), None);
    }

    #[test]
    fn builds_a_repo_card() {
        let repo: Repo = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/github_repo.json"
        ))
        .unwrap();
        let embed = repo_embed("https://github.com/tauri-apps/tauri", &repo);
        assert_eq!(embed.title.as_deref(), Some("tauri-apps/tauri"));
        assert_eq!(embed.author.as_ref().unwrap().name, "tauri-apps");
        assert!(embed.author.unwrap().icon.is_some());
        assert!(embed.description.is_some());
        let names: Vec<&str> = embed.fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["Stars", "Forks", "Language"]);
        assert!(embed.fields[0].value.ends_with('K'));
        assert_eq!(embed.fields[2].value, "Rust");
    }

    #[test]
    fn builds_issue_and_pull_cards_with_their_state() {
        let pull: Issue = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/github_pull.json"
        ))
        .unwrap();
        let embed = issue_embed(
            "https://github.com/tauri-apps/tauri/pull/16718",
            "tauri-apps",
            "tauri",
            &pull,
        );
        assert!(embed
            .title
            .as_deref()
            .unwrap()
            .starts_with("#16718 fix(bundler)"));
        assert_eq!(embed.fields[0], Field::inline("Pull request", "Merged"));
        assert_eq!(embed.color.as_deref(), Some("#8250df"));
        assert_eq!(embed.author.unwrap().name, "amrbashir");

        let issue: Issue = serde_json::from_str(include_str!(
            "../../../tests/fixtures/embeds/github_issue.json"
        ))
        .unwrap();
        let embed = issue_embed(
            "https://github.com/rust-lang/rust/issues/44265",
            "rust-lang",
            "rust",
            &issue,
        );
        assert_eq!(embed.fields[0], Field::inline("Issue", "Closed"));
        assert_eq!(
            embed.fields[1],
            Field::inline("Repository", "rust-lang/rust")
        );
        assert!(embed
            .fields
            .iter()
            .any(|f| f.name == "Labels" && f.value.contains("T-lang")));
        let body = embed.description.unwrap();
        assert!(body.chars().count() <= BODY_MAX);
        assert!(!body.contains("](") && !body.contains("<!--"));
    }

    #[test]
    fn reads_markdown_as_text() {
        let md = "## Summary\n<!-- hidden -->Fixes the **build** on `windows`.\n![shot](https://x/y.png)\nSee [the docs](https://docs.example) for more.\n```sh\nrm -rf /\n```\n- [x] tested";
        assert_eq!(
            text::clean(&plain_markdown(md), 500, true).as_deref(),
            Some("Summary\nFixes the build on windows.\nSee the docs for more.\ntested")
        );
    }
}
