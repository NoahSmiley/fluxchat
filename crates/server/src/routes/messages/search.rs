use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, QueryBuilder, Row, Sqlite, SqlitePool};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::{with_attachments, Message, MessageWithAttachments};
use crate::AppState;

const MAX_RESULTS: i64 = 50;
/// A search for words alone first looks among this many of the newest index rows that match
/// (`newest_matches`).
const NEWEST_MATCHES: i64 = 400;

const COLUMNS: &str = "m.id, m.channel_id, m.sender_id, m.content, m.created_at, m.edited_at,
    m.embeds, m.suppress_embeds, m.pinned_at, m.pinned_by, m.forward";

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
    sender_id: Option<String>,
    channel_id: Option<String>,
    has: Option<String>,
    mentions_username: Option<String>,
    /// Dates are `YYYY-MM-DD`; others are ignored.
    before: Option<String>,
    on: Option<String>,
    after: Option<String>,
}

impl SearchQuery {
    fn text(&self) -> Option<&str> {
        self.q.as_deref().map(str::trim).filter(|q| !q.is_empty())
    }

    fn has_filters(&self) -> bool {
        self.sender_id.is_some()
            || self.channel_id.is_some()
            || self.has.is_some()
            || self.mentions_username.is_some()
            || self.before.is_some()
            || self.on.is_some()
            || self.after.is_some()
    }
}

#[derive(Serialize)]
pub struct SearchResults<T> {
    items: Vec<T>,
}

/// GET /api/servers/{serverId}/messages/search?q=...&sender_id=...
///
/// Needs a text query or at least one filter.
pub async fn search_server_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Query(query): Query<SearchQuery>,
) -> AppResult<Json<SearchResults<MessageWithAttachments>>> {
    if membership::role(&state.db, &user.id, &server_id)
        .await?
        .is_none()
    {
        return Err(AppError::forbidden("Not a member"));
    }

    let words = query.text().map(fts_query).filter(|q| !q.is_empty());
    if words.is_none() && !query.has_filters() {
        return Err(AppError::bad_request(
            "Provide a search query or at least one filter",
        ));
    }

    // A broad search holds a connection for a second or more: at most
    // SEARCHES_AT_ONCE of them run, so the pool always has room for the rest.
    let _slot = state.search_slots.acquire().await?;
    let newest = match &words {
        Some(words) if !query.has_filters() => newest_matches(&state.db, &server_id, words).await?,
        _ => None,
    };
    let mut messages = match newest {
        Some(messages) => messages,
        None => search_all(&state.db, &server_id, &query, words.as_deref()).await?,
    };
    crate::polls::attach(&state.db, &user.id, &mut messages).await?;
    Ok(Json(SearchResults {
        items: with_attachments(&state.db, messages).await?,
    }))
}

/// The newest MAX_RESULTS messages of the server matching `words`, found among the newest
/// NEWEST_MATCHES index rows that match rather than among all of them (a common word matches
/// most of a server's messages: "the" at 500,000 took 1.26 s, this 18 ms).
///
/// Index rows are added as messages are sent, so their order is the messages' order, except
/// that an edit indexes its message anew. These are the newest results whenever at least
/// MAX_RESULTS of the rows looked at are of messages never edited: any match further back is
/// older than all of those (a message edited before them was also sent before them). `None`
/// otherwise, and the caller looks through every match.
async fn newest_matches(
    db: &SqlitePool,
    server_id: &str,
    words: &str,
) -> sqlx::Result<Option<Vec<Message>>> {
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS}, COUNT(*) FILTER (WHERE m.edited_at IS NULL) OVER () AS unedited
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         WHERE c.server_id = ?
           AND m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?
                        ORDER BY rowid DESC LIMIT ?)
         ORDER BY m.created_at DESC LIMIT ?"
    ))
    .bind(server_id)
    .bind(words)
    .bind(NEWEST_MATCHES)
    .bind(MAX_RESULTS)
    .fetch_all(db)
    .await?;
    let unedited: i64 = match rows.first() {
        Some(row) => row.try_get("unedited")?,
        None => 0,
    };
    if unedited < MAX_RESULTS {
        return Ok(None);
    }
    rows.iter()
        .map(Message::from_row)
        .collect::<Result<_, _>>()
        .map(Some)
}

/// The newest MAX_RESULTS messages of the server that match `query` (`words` is its text as an
/// FTS5 query).
async fn search_all(
    db: &SqlitePool,
    server_id: &str,
    query: &SearchQuery,
    words: Option<&str>,
) -> sqlx::Result<Vec<Message>> {
    let mut sql = QueryBuilder::<Sqlite>::new(format!(
        "SELECT {COLUMNS}
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         WHERE c.server_id = "
    ));
    sql.push_bind(server_id);

    // A mention is looked for among the messages with the name's words in the index, which
    // is far quicker than reading every message for it (LIKE can't use an index).
    let mention = query.mentions_username.as_deref().and_then(mention_phrase);
    let fts = match (words, mention.as_deref()) {
        (Some(words), Some(mention)) => Some(format!("{words} {mention}")),
        (words, mention) => words.or(mention).map(str::to_string),
    };
    if let Some(fts) = &fts {
        sql.push(" AND m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ")
            .push_bind(fts)
            .push(")");
    }
    if let Some(sender_id) = &query.sender_id {
        sql.push(" AND m.sender_id = ").push_bind(sender_id);
    }
    if let Some(channel_id) = &query.channel_id {
        sql.push(" AND m.channel_id = ").push_bind(channel_id);
    }
    if let Some(kind) = &query.has {
        sql.push(has_condition(kind));
    }
    // The index only narrows a mention down: what counts is still `@name` anywhere in the text.
    if let Some(username) = &query.mentions_username {
        sql.push(" AND m.content LIKE ")
            .push_bind(format!("%@{}%", like_literal(username)))
            .push(r" ESCAPE '\'");
    }
    if let Some(day) = query.before.as_deref().filter(|d| is_date(d)) {
        sql.push(" AND m.created_at < ").push_bind(day);
    }
    if let Some(day) = query.on.as_deref().filter(|d| is_date(d)) {
        sql.push(" AND m.created_at >= ")
            .push_bind(day)
            .push(" AND m.created_at < date(")
            .push_bind(day)
            .push(", '+1 day')");
    }
    if let Some(day) = query.after.as_deref().filter(|d| is_date(d)) {
        sql.push(" AND m.created_at >= date(")
            .push_bind(day)
            .push(", '+1 day')");
    }
    // Newest first. The order comes from an index (sender, channel or time), so SQLite stops at
    // the limit, except with a mentions: filter the index can't narrow (a name with no letters
    // or digits): a mention is rare and LIKE can't use an index, so reading the table in order
    // and sorting the few matches beats going through idx_messages_time a row at a time (58
    // against 112 ms at 500,000 messages). The unary + keeps SQLite from ordering by that index.
    let order = if query.mentions_username.is_some() && fts.is_none() {
        " ORDER BY +m.created_at DESC LIMIT "
    } else {
        " ORDER BY m.created_at DESC LIMIT "
    };
    sql.push(order).push_bind(MAX_RESULTS);

    sql.build_query_as::<Message>().fetch_all(db).await
}

/// SQL for the `has:` filter. A kind the server doesn't know, such as the
/// `event` that older desktop releases offer, matches nothing.
fn has_condition(kind: &str) -> &'static str {
    match kind {
        "image" => " AND EXISTS(SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.content_type LIKE 'image/%')",
        "video" => " AND EXISTS(SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.content_type LIKE 'video/%')",
        "sound" => " AND EXISTS(SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.content_type LIKE 'audio/%')",
        "file" => " AND EXISTS(SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.content_type NOT LIKE 'image/%' AND a.content_type NOT LIKE 'video/%' AND a.content_type NOT LIKE 'audio/%')",
        "link" => " AND (m.content LIKE '%http://%' OR m.content LIKE '%https://%')",
        _ => " AND 0 = 1",
    }
}

/// `text` for a LIKE pattern with `ESCAPE '\'`: its `_` (usernames have them), `%` and `\`
/// match only themselves rather than any character or run of them.
fn like_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '_' | '%' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `YYYY-MM-DD`.
fn is_date(s: &str) -> bool {
    s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
}

/// Turns free text into an FTS5 query that prefix-matches every word in the messages' text.
/// Each word is quoted: bare punctuation such as an apostrophe is an FTS5 syntax error. The
/// index also holds each message's id (`ws::handler::chat` deletes by it), whose parts would
/// match too: "a" or "dead" found messages by their ids.
fn fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .map(|word| {
            word.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '\'')
                .collect::<String>()
        })
        .filter(|word| word.chars().any(char::is_alphanumeric))
        .map(|word| format!("plaintext : \"{word}\"*"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// An FTS5 query for the messages whose text may say `@username`: the name's words in order,
/// the last as a prefix (`@rob_003x` says `@rob_003` as LIKE reads it). The index keeps words
/// stemmed, so a name glued to more letters that stem differently is missed (`@happyface` when
/// looking for happy, whose stem is "happi"); the desktop doesn't count that as a mention of
/// them either (src/lib/mention.ts). `None` for a name the index can't narrow: one with no
/// letters or digits, or with a character no username has (the index splits words differently
/// there).
fn mention_phrase(username: &str) -> Option<String> {
    if !username.chars().all(crate::validation::is_username_char) {
        return None;
    }
    let words: Vec<&str> = username
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    (!words.is_empty()).then(|| format!("plaintext : \"{}\"*", words.join(" ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts_query_quotes_and_prefixes_each_word_of_the_text() {
        assert_eq!(
            fts_query("hello  world"),
            r#"plaintext : "hello"* plaintext : "world"*"#
        );
        assert_eq!(fts_query("don't!"), r#"plaintext : "don't"*"#);
        assert_eq!(fts_query("' !! ..."), "");
    }

    #[test]
    fn mention_phrases_follow_the_names_words() {
        assert_eq!(
            mention_phrase("rob_003").as_deref(),
            Some(r#"plaintext : "rob 003"*"#)
        );
        assert_eq!(
            mention_phrase("a-b").as_deref(),
            Some(r#"plaintext : "a b"*"#)
        );
        assert_eq!(
            mention_phrase("noah").as_deref(),
            Some(r#"plaintext : "noah"*"#)
        );
        // Nothing the index holds, or not a username: LIKE alone.
        assert_eq!(mention_phrase("__"), None);
        assert_eq!(mention_phrase("%"), None);
        assert_eq!(mention_phrase("jo\"sé"), None);
    }

    #[test]
    fn an_unknown_has_kind_matches_nothing() {
        assert_eq!(has_condition("event"), " AND 0 = 1");
        assert_ne!(has_condition("link"), " AND 0 = 1");
    }

    #[test]
    fn like_literal_escapes_the_wildcards() {
        assert_eq!(like_literal("rob_003"), r"rob\_003");
        assert_eq!(like_literal(r"100%\"), r"100\%\\");
        assert_eq!(like_literal("plain-name"), "plain-name");
    }

    #[test]
    fn is_date_accepts_only_iso_days() {
        assert!(is_date("2026-03-04"));
        assert!(!is_date("2026-3-04"));
        assert!(!is_date("2026/03/04"));
        assert!(!is_date("2026-03-04T00:00"));
    }
}
