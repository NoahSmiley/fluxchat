use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite};
use std::sync::Arc;

use super::{require_channel_access, with_attachments, MessageWithAttachments};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Message;
use crate::AppState;

const MAX_RESULTS: i64 = 50;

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

/// GET /api/channels/{channelId}/messages/search?q=...
pub async fn search_messages(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<SearchQuery>,
) -> AppResult<Json<SearchResults<Message>>> {
    let text = query
        .text()
        .ok_or_else(|| AppError::bad_request("Missing query"))?;
    require_channel_access(&state.db, &user.id, &channel_id, "Not a member").await?;

    let fts_query = fts_query(text);
    if fts_query.is_empty() {
        return Ok(Json(SearchResults { items: Vec::new() }));
    }

    let _slot = state.search_slots.acquire().await?;
    let items = sqlx::query_as(
        "SELECT m.* FROM messages m
         JOIN (SELECT message_id, rank FROM messages_fts WHERE messages_fts MATCH ?) fts
           ON fts.message_id = m.id
         WHERE m.channel_id = ?
         ORDER BY fts.rank
         LIMIT ?",
    )
    .bind(&fts_query)
    .bind(&channel_id)
    .bind(MAX_RESULTS)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(SearchResults { items }))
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

    let fts_query = query.text().map(fts_query).filter(|q| !q.is_empty());
    if fts_query.is_none() && !query.has_filters() {
        return Err(AppError::bad_request(
            "Provide a search query or at least one filter",
        ));
    }

    // A broad search holds a connection for a second or more: at most
    // SEARCHES_AT_ONCE of them run, so the pool always has room for the rest.
    let _slot = state.search_slots.acquire().await?;
    let mut sql = QueryBuilder::<Sqlite>::new(
        "SELECT m.id, m.channel_id, m.sender_id, m.content, m.created_at, m.edited_at, m.embeds, m.suppress_embeds
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         WHERE c.server_id = ",
    );
    sql.push_bind(&server_id);

    if let Some(fts) = &fts_query {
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
    // the limit, except with a mentions: filter: a mention is rare and LIKE can't use an index,
    // so reading the table in order and sorting the few matches beats going through
    // idx_messages_time a row at a time (58 against 112 ms at 500,000 messages). The unary +
    // keeps SQLite from ordering by that index.
    let order = if query.mentions_username.is_some() {
        " ORDER BY +m.created_at DESC LIMIT "
    } else {
        " ORDER BY m.created_at DESC LIMIT "
    };
    sql.push(order).push_bind(MAX_RESULTS);

    let messages = sql.build_query_as::<Message>().fetch_all(&state.db).await?;
    Ok(Json(SearchResults {
        items: with_attachments(&state.db, messages).await?,
    }))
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

/// Turns free text into an FTS5 query that prefix-matches every word. Each word
/// is quoted: bare punctuation such as an apostrophe is an FTS5 syntax error.
fn fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .map(|word| {
            word.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '\'')
                .collect::<String>()
        })
        .filter(|word| word.chars().any(char::is_alphanumeric))
        .map(|word| format!("\"{word}\"*"))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts_query_quotes_and_prefixes_each_word() {
        assert_eq!(fts_query("hello  world"), r#""hello"* "world"*"#);
        assert_eq!(fts_query("don't!"), r#""don't"*"#);
        assert_eq!(fts_query("' !! ..."), "");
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
