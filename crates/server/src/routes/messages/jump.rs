//! History back to a message, in one request, for jumping to it (from a pin, a search result or
//! a forward) while the client's list stays one unbroken run down to the newest message.

use serde::Deserialize;
use sqlx::SqlitePool;

use crate::models::{Message, PaginatedResponse};

/// The most messages one request brings; a message further back takes more than one.
const MAX_BACK: usize = 1000;
/// Messages brought from before the one jumped to, so it doesn't open at the very top.
const CONTEXT: i64 = 25;

/// The query of GET /api/channels/{channelId}/messages.
#[derive(Deserialize)]
pub struct HistoryQuery {
    /// The page before this time (the oldest message the client holds), or the newest page.
    pub cursor: Option<String>,
    /// Instead of a page: every message before `cursor` back to this time (the `createdAt` of
    /// the message to jump to), and `CONTEXT` more before it.
    pub back_to: Option<String>,
    /// Catching up instead: the up to 100 messages after this time, oldest first. Alone.
    pub after: Option<String>,
}

/// The messages before `cursor` (or the newest) back to `back_to` and `CONTEXT` before it,
/// oldest first: at most `MAX_BACK`, the newest of them when there are more, so the result always
/// joins on to what the client holds. `cursor` and `has_more` work as for a page.
pub async fn load_back_to(
    db: &SqlitePool,
    channel_id: &str,
    cursor: Option<&str>,
    back_to: &str,
) -> sqlx::Result<PaginatedResponse<Message>> {
    // The oldest message to bring: the CONTEXT-th before `back_to`, or all of them when there
    // are fewer. An empty string sorts before every timestamp.
    let floor = "COALESCE((SELECT created_at FROM messages WHERE channel_id = ?1 AND created_at < ?2
                           ORDER BY created_at DESC LIMIT 1 OFFSET ?3), '')";
    let before = if cursor.is_some() {
        " AND created_at < ?4"
    } else {
        ""
    };
    let sql = format!(
        "SELECT * FROM messages WHERE channel_id = ?1{before} AND created_at >= {floor}
         ORDER BY created_at DESC LIMIT {}",
        MAX_BACK + 1
    );
    let mut query = sqlx::query_as(&sql)
        .bind(channel_id)
        .bind(back_to)
        .bind(CONTEXT - 1);
    if let Some(cursor) = cursor {
        query = query.bind(cursor);
    }
    let mut rows: Vec<Message> = query.fetch_all(db).await?;
    let truncated = rows.len() > MAX_BACK;
    rows.truncate(MAX_BACK);
    rows.reverse();

    // Where the client's list now begins: the oldest message brought, or where it began.
    let oldest = rows
        .first()
        .map(|m| m.created_at.clone())
        .or_else(|| cursor.map(str::to_string));
    let has_more = match &oldest {
        Some(_) if truncated => true,
        Some(oldest) => {
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE channel_id = ? AND created_at < ?)",
            )
            .bind(channel_id)
            .bind(oldest)
            .fetch_one(db)
            .await?
        }
        None => false,
    };
    Ok(PaginatedResponse {
        items: rows,
        cursor: oldest,
        has_more,
    })
}
