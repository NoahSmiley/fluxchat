//! Threads: conversations started from a channel message, each a channel of its own (type
//! `thread`, its `parent_id` the text channel it started in), so everything messages do (history,
//! sending, editing, reactions, attachments, typing, search, subscriptions) works in it unchanged.
//! The `threads` table says what a thread started from and how busy it is, `thread_members` who
//! follows it. The routes are in `routes::threads`; this holds the model, the bookkeeping each
//! message does in the same write, what the gateway is told, and the cleanup.
//!
//! Unless a server's admins turn it off, old threads are cleaned up ([`clean_up`]): a thread is
//! archived after a while without a message, by how alive it was (a day when it has two messages
//! or fewer, three days, a week once it has twenty), which ends following it; it leaves the
//! clients' lists of active threads, and its next message reopens it. One with no messages is
//! deleted after a day.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use sqlx::{QueryBuilder, Sqlite, SqliteConnection, SqlitePool};

use crate::models::Message;
use crate::ws::events::ServerEvent;
use crate::ws::gateway::GatewayState;
use crate::AppState;

/// The longest a thread's name may be, in characters.
pub const MAX_NAME_CHARS: usize = 100;

/// A thread, as the routes answer with it and the gateway announces it.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    /// Its channel's id: its messages are that channel's.
    pub id: String,
    pub server_id: String,
    pub parent_channel_id: String,
    pub name: String,
    /// The message it started from; `None` once that message is deleted.
    pub starter_message_id: Option<String>,
    pub creator_id: String,
    pub created_at: String,
    pub last_message_at: String,
    pub message_count: i64,
    pub archived: bool,
    pub archived_at: Option<String>,
    /// The last three people who wrote in it (fewer if fewer did), the most recent first: the
    /// faces on the line under its starter message.
    #[sqlx(try_from = "Option<String>")]
    pub recent_sender_ids: RecentSenders,
}

/// User ids, read as one column of them joined by commas (ids have none).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(transparent)]
pub struct RecentSenders(pub Vec<String>);

impl From<Option<String>> for RecentSenders {
    fn from(joined: Option<String>) -> Self {
        let ids = joined.unwrap_or_default();
        RecentSenders(
            ids.split(',')
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .collect(),
        )
    }
}

/// A thread with whether the person asking follows it (never broadcast: it is theirs alone).
#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForUser {
    #[serde(flatten)]
    #[sqlx(flatten)]
    pub thread: Thread,
    pub following: bool,
}

/// The [`Thread`] columns, over `threads t JOIN channels c ON c.id = t.channel_id` ([`FROM`]).
/// Its recent senders come from its messages (`idx_messages_channel_time`): each sender once, by
/// their latest message, newest first.
const COLUMNS: &str =
    "t.channel_id AS id, c.server_id, t.parent_channel_id, c.name, t.starter_message_id, \
     t.creator_id, t.created_at, t.last_message_at, t.message_count, \
     t.archived_at IS NOT NULL AS archived, t.archived_at, \
     (SELECT group_concat(sender_id, ',' ORDER BY latest DESC, sender_id) FROM \
        (SELECT m.sender_id, MAX(m.created_at) AS latest FROM messages m WHERE m.channel_id = t.channel_id \
         GROUP BY m.sender_id ORDER BY latest DESC, m.sender_id LIMIT 3)) AS recent_sender_ids";
const FROM: &str = "threads t JOIN channels c ON c.id = t.channel_id";

/// The thread `id`, if there is one.
pub async fn load(db: impl sqlx::SqliteExecutor<'_>, id: &str) -> sqlx::Result<Option<Thread>> {
    sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM {FROM} WHERE t.channel_id = ?"
    ))
    .bind(id)
    .fetch_optional(db)
    .await
}

/// The thread `id` with whether `user_id` follows it.
pub async fn load_for(
    db: &SqlitePool,
    id: &str,
    user_id: &str,
) -> sqlx::Result<Option<ThreadForUser>> {
    sqlx::query_as(&format!(
        "SELECT {COLUMNS}, EXISTS(SELECT 1 FROM thread_members m WHERE m.thread_id = t.channel_id AND m.user_id = ?)
           AS following
         FROM {FROM} WHERE t.channel_id = ?"
    ))
    .bind(user_id)
    .bind(id)
    .fetch_optional(db)
    .await
}

/// Archived threads come in pages of this many.
pub const ARCHIVED_PAGE: i64 = 25;

/// Which of a server's threads [`list_for`] lists.
#[derive(Debug, Default, Clone, Copy)]
pub struct ListFilter<'a> {
    /// Only this channel's.
    pub channel_id: Option<&'a str>,
    /// The archived ones, a page at a time, in place of the active ones.
    pub archived: bool,
    /// The archived ones before this last message time (the page before's cursor).
    pub before: Option<&'a str>,
    /// Only those whose names hold this, in any case (ASCII; others as written).
    pub search: Option<&'a str>,
}

/// `text` for a LIKE pattern: its own `%`, `_` and `\` match only themselves (`ESCAPE '\'`).
fn like_escaped(text: &str) -> String {
    text.chars()
        .flat_map(|c| match c {
            '%' | '_' | '\\' => vec!['\\', c],
            c => vec![c],
        })
        .collect()
}

/// A server's threads with whether `user_id` follows each, the most recently active first: the
/// active ones (all of them), or a page of the archived ones ([`ListFilter`]).
pub async fn list_for(
    db: &SqlitePool,
    server_id: &str,
    user_id: &str,
    filter: ListFilter<'_>,
) -> sqlx::Result<Vec<ThreadForUser>> {
    let ListFilter {
        channel_id,
        archived,
        before,
        search,
    } = filter;
    let mut sql = QueryBuilder::<Sqlite>::new(format!(
        "SELECT {COLUMNS}, EXISTS(SELECT 1 FROM thread_members m WHERE m.thread_id = t.channel_id AND m.user_id = "
    ));
    sql.push_bind(user_id)
        .push(format!(") AS following FROM {FROM} WHERE c.server_id = "))
        .push_bind(server_id)
        .push(if archived {
            " AND t.archived_at IS NOT NULL"
        } else {
            " AND t.archived_at IS NULL"
        });
    if let Some(channel_id) = channel_id {
        sql.push(" AND t.parent_channel_id = ")
            .push_bind(channel_id);
    }
    if let (true, Some(before)) = (archived, before) {
        sql.push(" AND t.last_message_at < ").push_bind(before);
    }
    if let Some(search) = search {
        sql.push(" AND c.name LIKE ")
            .push_bind(format!("%{}%", like_escaped(search)))
            .push(" ESCAPE '\\'");
    }
    sql.push(" ORDER BY t.last_message_at DESC");
    if archived {
        // One more than a page: it only says there are older ones.
        sql.push(" LIMIT ").push_bind(ARCHIVED_PAGE + 1);
    }
    sql.build_query_as().fetch_all(db).await
}

/// The threads started by any of `message_ids`, by starter message: what a history page shows
/// under those messages, read in one query.
pub async fn started_by(
    db: &SqlitePool,
    message_ids: &[&str],
) -> sqlx::Result<HashMap<String, Thread>> {
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut sql = QueryBuilder::<Sqlite>::new(format!(
        "SELECT {COLUMNS} FROM {FROM} WHERE t.starter_message_id IN ("
    ));
    let mut ids = sql.separated(", ");
    for id in message_ids {
        ids.push_bind(*id);
    }
    ids.push_unseparated(")");
    let threads: Vec<Thread> = sql.build_query_as().fetch_all(db).await?;
    Ok(threads
        .into_iter()
        .filter_map(|thread| Some((thread.starter_message_id.clone()?, thread)))
        .collect())
}

/// A name as given, on one line: runs of whitespace (newlines too) become one space.
pub fn clean_name(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The name a thread gets when it is given none: the start of the first line of its message that
/// isn't a quote (a reply's quote comes first), or "Thread" for a message with no such text.
pub fn default_name(content: &str) -> String {
    let line = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('>'))
        .map(clean_name)
        .unwrap_or_default();
    if line.is_empty() {
        return "Thread".to_string();
    }
    match line.char_indices().nth(MAX_NAME_CHARS) {
        Some((end, _)) => line[..end].trim_end().to_string(),
        None => line,
    }
}

// ── What each message does to its thread, in the same write ──

/// What a new message did to its thread.
pub struct Activity {
    /// The thread as it is now.
    pub thread: Thread,
    /// It was archived until this message.
    pub reopened: bool,
}

/// Counts a new message in its thread, in the transaction that stores it: the thread's count and
/// last message time go up, an archived thread reopens, and the sender follows it. `None` for a
/// message in any other channel.
pub async fn record_message(
    conn: &mut SqliteConnection,
    message: &Message,
) -> sqlx::Result<Option<Activity>> {
    let archived: Option<bool> =
        sqlx::query_scalar("SELECT archived_at IS NOT NULL FROM threads WHERE channel_id = ?")
            .bind(&message.channel_id)
            .fetch_optional(&mut *conn)
            .await?;
    let Some(reopened) = archived else {
        return Ok(None);
    };
    sqlx::query(
        "UPDATE threads SET message_count = message_count + 1, last_message_at = ?, archived_at = NULL
         WHERE channel_id = ?",
    )
    .bind(&message.created_at)
    .bind(&message.channel_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT OR IGNORE INTO thread_members (thread_id, user_id, joined_at) VALUES (?, ?, ?)",
    )
    .bind(&message.channel_id)
    .bind(&message.sender_id)
    .bind(&message.created_at)
    .execute(&mut *conn)
    .await?;
    Ok(load(&mut *conn, &message.channel_id)
        .await?
        .map(|thread| Activity { thread, reopened }))
}

/// Before a message goes out to its thread: the starter message's line in the parent channel
/// takes the new count and time. A thread the message reopened comes back for everyone, and those
/// watching the parent channel are subscribed to it again first, so the message itself reaches
/// them (clients don't keep archived threads subscribed).
pub async fn announce_message(state: &AppState, activity: &Activity) {
    let event = ServerEvent::ThreadUpdate {
        thread: activity.thread.clone(),
    };
    if activity.reopened {
        watch_with_parent(&state.gateway, &activity.thread).await;
        announce_to_members(state, &activity.thread.server_id, &event).await;
    } else {
        state
            .gateway
            .broadcast_channel(&activity.thread.parent_channel_id, &event, None)
            .await;
    }
}

/// Before a message is deleted, in the transaction that deletes it: the thread it was in counts
/// one fewer. Returns the threads to announce once it's gone: that one, and the one it started
/// (whose starter the delete clears).
pub async fn record_delete(
    conn: &mut SqliteConnection,
    message_id: &str,
    channel_id: &str,
) -> sqlx::Result<Vec<String>> {
    let mut touched: Vec<String> = sqlx::query_scalar(
        "UPDATE threads SET message_count = MAX(message_count - 1, 0) WHERE channel_id = ? RETURNING channel_id",
    )
    .bind(channel_id)
    .fetch_all(&mut *conn)
    .await?;
    touched.extend(
        sqlx::query_scalar::<_, String>(
            "SELECT channel_id FROM threads WHERE starter_message_id = ?",
        )
        .bind(message_id)
        .fetch_all(&mut *conn)
        .await?,
    );
    Ok(touched)
}

/// Tells the parent channels' watchers what a deletion changed in `threads` (record_delete).
pub async fn announce_changed(state: &AppState, threads: &[String]) {
    for id in threads {
        match load(&state.db, id).await {
            Ok(Some(thread)) => {
                let parent = thread.parent_channel_id.clone();
                let event = ServerEvent::ThreadUpdate { thread };
                state.gateway.broadcast_channel(&parent, &event, None).await;
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("Loading thread {id} to announce it: {e}"),
        }
    }
}

// ── The gateway ──

/// Subscribes everyone watching the thread's parent channel to the thread: a new thread, or one
/// coming back from the archive, reaches them at once, before their own join. They passed the same
/// membership check to watch the parent (it is in the same server).
pub async fn watch_with_parent(gateway: &GatewayState, thread: &Thread) {
    let mut subs = gateway.channel_subs.0.write().await;
    let watchers: Vec<_> = subs
        .get(&thread.parent_channel_id)
        .map(|ids| ids.iter().copied().collect())
        .unwrap_or_default();
    if !watchers.is_empty() {
        subs.entry(thread.id.clone()).or_default().extend(watchers);
    }
}

/// Sends `event` to every connection of the server's members.
pub async fn announce_to_members(state: &AppState, server_id: &str, event: &ServerEvent) {
    let members: Vec<String> =
        match sqlx::query_scalar("SELECT user_id FROM memberships WHERE server_id = ?")
            .bind(server_id)
            .fetch_all(&state.db)
            .await
        {
            Ok(members) => members,
            Err(e) => {
                tracing::warn!("Listing the members of {server_id} for a thread event: {e}");
                return;
            }
        };
    let members: HashSet<String> = members.into_iter().collect();
    state.gateway.send_to_users(&members, event, None).await;
}

// ── Cleaning up ──

/// A thread with this many messages or fewer is quiet: it is archived after a third of the
/// archive time (a day), and one with none at all is deleted then.
pub const QUIET_MESSAGES: i64 = 2;
/// A thread with this many messages or more is busy: it is archived after seven thirds of the
/// archive time (a week).
pub const BUSY_MESSAGES: i64 = 20;

/// How long a thread with `messages` waits without a new one before it is cleaned up, by how
/// alive it was, given the archive time (`Config::thread_archive_after_secs`, three days): a
/// third of it when quiet (an empty one is deleted then, any other archived), the time itself
/// for the rest, seven thirds of it when busy.
pub fn quiet_for(messages: i64, archive_after_secs: u64) -> Duration {
    let millis = archive_after_secs.saturating_mul(1000);
    Duration::from_millis(if messages <= QUIET_MESSAGES {
        millis / 3
    } else if messages >= BUSY_MESSAGES {
        millis.saturating_mul(7) / 3
    } else {
        millis
    })
}

/// What a cleanup did.
#[derive(Debug, Default)]
pub struct Cleanup {
    /// The threads it archived, as they are now.
    pub archived: Vec<Thread>,
    /// The empty threads it deleted, by id.
    pub deleted: Vec<String>,
}

/// Cleans up the threads of every server that has it on (`servers.thread_cleanup`, the default),
/// so the lists never pile up and nothing anyone wrote is lost. A thread quiet past its time
/// ([`quiet_for`]) is archived, and following it ends for everyone (posting in it again reopens
/// it and follows it again, for the one who posts). A thread that has had no message for the
/// quiet time and holds none is deleted; the message it started from stays. The members of each
/// one's server are told.
pub async fn clean_up(state: &AppState) -> sqlx::Result<Cleanup> {
    let now = chrono::Utc::now();
    let base = state.config.thread_archive_after_secs;
    let before = |messages: i64| {
        let quiet = chrono::TimeDelta::from_std(quiet_for(messages, base)).unwrap_or(chrono::TimeDelta::MAX);
        now.checked_sub_signed(quiet)
            .unwrap_or(chrono::DateTime::<chrono::Utc>::MIN_UTC)
            .to_rfc3339()
    };
    let (quiet, normal, busy) = (before(1), before(QUIET_MESSAGES + 1), before(BUSY_MESSAGES));

    let mut tx = state.db.begin().await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "UPDATE threads SET archived_at = ?1
         WHERE archived_at IS NULL AND message_count > 0
           AND last_message_at < CASE WHEN message_count <= ?2 THEN ?3 WHEN message_count >= ?4 THEN ?5 ELSE ?6 END
           AND channel_id IN (SELECT c.id FROM channels c JOIN servers s ON s.id = c.server_id
                              WHERE s.thread_cleanup = 1)
         RETURNING channel_id",
    )
    .bind(now.to_rfc3339())
    .bind(QUIET_MESSAGES)
    .bind(&quiet)
    .bind(BUSY_MESSAGES)
    .bind(&busy)
    .bind(&normal)
    .fetch_all(&mut *tx)
    .await?;
    for id in &ids {
        sqlx::query("DELETE FROM thread_members WHERE thread_id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    let mut archived = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(thread) = load(&state.db, &id).await? {
            let event = ServerEvent::ThreadUpdate {
                thread: thread.clone(),
            };
            announce_to_members(state, &thread.server_id, &event).await;
            archived.push(thread);
        }
    }

    let empty: Vec<Thread> = sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM {FROM} JOIN servers s ON s.id = c.server_id
         WHERE s.thread_cleanup = 1 AND t.message_count = 0 AND t.last_message_at < ?"
    ))
    .bind(&quiet)
    .fetch_all(&state.db)
    .await?;
    let mut deleted = Vec::new();
    for thread in empty {
        // Only while it holds nothing: a message written since keeps it.
        let gone = sqlx::query(
            "DELETE FROM channels WHERE id = ?1 AND type = 'thread'
               AND NOT EXISTS (SELECT 1 FROM messages WHERE channel_id = ?1)",
        )
        .bind(&thread.id)
        .execute(&state.db)
        .await?
        .rows_affected()
            > 0;
        if !gone {
            continue;
        }
        let event = ServerEvent::ThreadDeleted {
            thread_id: thread.id.clone(),
            parent_channel_id: thread.parent_channel_id,
            server_id: thread.server_id.clone(),
            starter_message_id: thread.starter_message_id,
        };
        announce_to_members(state, &thread.server_id, &event).await;
        deleted.push(thread.id);
    }
    Ok(Cleanup { archived, deleted })
}

/// How often the cleanup looks: a quarter of the archive time, at most every ten minutes, so a
/// thread is cleaned up within ten minutes of its time.
pub fn sweep_every(archive_after_secs: u64) -> Duration {
    Duration::from_secs((archive_after_secs / 4).clamp(1, 600))
}

/// Runs the cleanup for as long as the server does, starting now.
pub fn spawn_archiver(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(sweep_every(state.config.thread_archive_after_secs));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            every.tick().await;
            match clean_up(&state).await {
                Ok(done) if !done.archived.is_empty() || !done.deleted.is_empty() => {
                    tracing::info!(
                        "Threads: archived {} quiet, deleted {} empty",
                        done.archived.len(),
                        done.deleted.len()
                    );
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("Cleaning up threads: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_default_name_is_the_start_of_the_message_past_a_reply_quote() {
        assert_eq!(
            default_name("> @maya: the stutter\ncan you   look\nsecond line"),
            "can you look"
        );
        assert_eq!(default_name("   \n> only a quote"), "Thread");
        assert_eq!(default_name(" "), "Thread");
        let long = "é".repeat(150);
        assert_eq!(default_name(&long).chars().count(), MAX_NAME_CHARS);
    }

    #[test]
    fn names_are_one_line() {
        assert_eq!(clean_name("  plans\nfor\t friday "), "plans for friday");
    }

    #[test]
    fn a_thread_waits_by_how_alive_it_was() {
        let three_days = 3 * 86_400;
        let days = |messages| quiet_for(messages, three_days).as_secs() as f64 / 86_400.0;
        // Empty ones (deleted) and quiet ones (archived) after a day, most after three, busy ones a week.
        assert_eq!([days(0), days(1), days(2)], [1.0, 1.0, 1.0]);
        assert_eq!([days(3), days(19)], [3.0, 3.0]);
        assert_eq!([days(20), days(500)], [7.0, 7.0]);
        // Shortened for tests, they keep their proportions.
        assert_eq!(quiet_for(1, 3), Duration::from_secs(1));
        assert_eq!(quiet_for(25, 3), Duration::from_secs(7));
    }

    #[test]
    fn the_sweep_looks_often_enough() {
        assert_eq!(sweep_every(3 * 86_400), Duration::from_secs(600));
        assert_eq!(sweep_every(20), Duration::from_secs(5));
        assert_eq!(sweep_every(0), Duration::from_secs(1));
    }
}
