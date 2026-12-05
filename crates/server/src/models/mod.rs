mod message;
mod server;
mod user;

pub use message::*;
pub use server::*;
pub use user::*;

use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, FromRow, SqlitePool};

/// Messages in a page.
const PAGE_SIZE: usize = 50;

/// A page of a time-ordered list, oldest item first. `cursor` is the oldest
/// item's timestamp; pass it back to fetch the page before this one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaginatedResponse<T> {
    pub items: Vec<T>,
    pub cursor: Option<String>,
    pub has_more: bool,
}

/// Which page to fetch: the newest, or the one before `cursor`.
#[derive(Deserialize)]
pub struct PageQuery {
    pub cursor: Option<String>,
}

impl<T: for<'r> FromRow<'r, SqliteRow> + Send + Unpin> PaginatedResponse<T> {
    /// The page of `table`'s rows whose `column` is `id`, before `cursor` or the newest.
    pub async fn load(
        db: &SqlitePool,
        (table, column, id): (&str, &str, &str),
        cursor: Option<&str>,
        created_at: impl Fn(&T) -> &str,
    ) -> sqlx::Result<Self> {
        // Two statements, not `? IS NULL OR created_at < ?`: with the OR, SQLite can't start at
        // the cursor in the (column, created_at) index and reads every newer row first.
        let before = if cursor.is_some() {
            " AND created_at < ?"
        } else {
            ""
        };
        let sql = format!(
            "SELECT * FROM {table} WHERE {column} = ?{before} ORDER BY created_at DESC LIMIT {}",
            PAGE_SIZE + 1
        );
        let mut query = sqlx::query_as(&sql).bind(id);
        if let Some(cursor) = cursor {
            query = query.bind(cursor);
        }
        let mut rows: Vec<T> = query.fetch_all(db).await?;
        // The extra row only says that there are older ones.
        let has_more = rows.len() > PAGE_SIZE;
        rows.truncate(PAGE_SIZE);
        rows.reverse();
        Ok(Self {
            cursor: rows.first().map(|row| created_at(row).to_string()),
            items: rows,
            has_more,
        })
    }
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ListeningSession {
    pub id: String,
    pub voice_channel_id: String,
    pub host_user_id: String,
    pub current_track_uri: Option<String>,
    pub current_track_position_ms: i64,
    pub is_playing: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Where a queued track plays from when a client doesn't say: `spotify` (the
/// other source is `youtube`).
pub fn default_track_source() -> String {
    "spotify".to_string()
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: String,
    pub session_id: String,
    pub track_uri: String,
    pub track_name: String,
    pub track_artist: String,
    pub track_album: Option<String>,
    pub track_image_url: Option<String>,
    pub track_duration_ms: i64,
    pub added_by_user_id: String,
    pub position: i64,
    pub created_at: String,
    pub source: String,
}
