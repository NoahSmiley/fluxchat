//! Read state: how far each person has read each text channel and DM, kept by the server so that
//! reading on one device clears unread on the others, and so a phone's badge can be counted.
//!
//! A read point is a message's time (and the message): acks move it forward, never back. A person
//! gets a baseline the first time their read state is asked for or written; a channel they have
//! no read point in reads as read up to it. So nothing old turns unread when read state begins,
//! and a channel made later counts from its first message.

use serde::Serialize;
use sqlx::SqlitePool;
use std::collections::HashSet;

/// Messages after the read point that mentions are counted over, newest first.
const MENTION_WINDOW: i64 = 500;

/// Whether `content` mentions `username` as the desktop finds a mention (src/lib/mention.ts):
/// `@username`, `@everyone` or `@here`, in any case, not glued to a letter, digit or `_` on either
/// side (`a@alice` and `@alices` aren't mentions of alice).
pub fn mentions(content: &str, username: &str) -> bool {
    ["everyone", "here", username]
        .iter()
        .any(|name| mentions_name(content, name))
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Whether `@name` stands on its own in `content`. Byte by byte: the names are ASCII, and no byte
/// of a multi-byte character is an ASCII letter, so other scripts never match or glue.
fn mentions_name(content: &str, name: &str) -> bool {
    let (text, name) = (content.as_bytes(), name.as_bytes());
    text.iter().enumerate().any(|(at, &b)| {
        let end = at + 1 + name.len();
        b == b'@'
            && (at == 0 || !is_word_byte(text[at - 1]))
            && text
                .get(at + 1..end)
                .is_some_and(|word| word.eq_ignore_ascii_case(name))
            && text.get(end).is_none_or(|&next| !is_word_byte(next))
    })
}

/// One channel or DM in `GET /api/me/read-states`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadState {
    pub channel_id: String,
    /// Null while only the baseline applies.
    pub last_read_at: Option<String>,
    pub last_read_message_id: Option<String>,
    /// A message after the read point from someone else (in a thread, for someone who follows it).
    pub unread: bool,
    /// In a text channel or thread, how many of those mention the reader (among the newest 500); in
    /// a DM, how many there are (a DM can't be read for mentions, and always counts).
    pub mentions: i64,
}

/// Who may read a channel id: a text channel's members, a DM's two people.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Text,
    Dm,
    /// The channel exists, but isn't the reader's.
    Forbidden,
    Unknown,
}

pub async fn access(db: &SqlitePool, user_id: &str, channel_id: &str) -> sqlx::Result<Access> {
    match crate::membership::can_access_channel(db, user_id, channel_id).await? {
        Some(true) => return Ok(Access::Text),
        Some(false) => return Ok(Access::Forbidden),
        None => {}
    }
    Ok(
        match crate::routes::dms::dm_participants(db, channel_id).await? {
            Some((a, b)) if a == user_id || b == user_id => Access::Dm,
            Some(_) => Access::Forbidden,
            None => Access::Unknown,
        },
    )
}

/// The user's baseline, set to now the first time it is needed.
pub async fn baseline(db: &SqlitePool, user_id: &str) -> sqlx::Result<String> {
    sqlx::query("INSERT OR IGNORE INTO read_baselines (user_id, at) VALUES (?, ?)")
        .bind(user_id)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(db)
        .await?;
    sqlx::query_scalar("SELECT at FROM read_baselines WHERE user_id = ?")
        .bind(user_id)
        .fetch_one(db)
        .await
}

/// What an ack did.
#[derive(Debug, PartialEq, Eq)]
pub enum Acked {
    /// The read point moved to the message, at its time.
    Moved { last_read_at: String },
    /// The message isn't after the read point.
    Stayed,
}

/// Why an ack was refused.
#[derive(Debug)]
pub enum AckRefused {
    UnknownChannel,
    Forbidden,
    /// Not a message of that channel.
    UnknownMessage,
    Db(sqlx::Error),
}

impl From<sqlx::Error> for AckRefused {
    fn from(e: sqlx::Error) -> Self {
        Self::Db(e)
    }
}

/// Moves the user's read point in the channel (a text channel or a DM they can read) to the
/// message, if it is newer than where they had read to.
pub async fn ack(
    db: &SqlitePool,
    user_id: &str,
    channel_id: &str,
    message_id: &str,
) -> Result<Acked, AckRefused> {
    let sql = match access(db, user_id, channel_id).await? {
        Access::Text => "SELECT created_at FROM messages WHERE id = ? AND channel_id = ?",
        Access::Dm => "SELECT created_at FROM dm_messages WHERE id = ? AND dm_channel_id = ?",
        Access::Forbidden => return Err(AckRefused::Forbidden),
        Access::Unknown => return Err(AckRefused::UnknownChannel),
    };
    let created_at: String = sqlx::query_scalar(sql)
        .bind(message_id)
        .bind(channel_id)
        .fetch_optional(db)
        .await?
        .ok_or(AckRefused::UnknownMessage)?;
    baseline(db, user_id).await?;
    // Never back: not before the baseline when there is no read point yet, nor before the read
    // point. One statement, so acks racing each other can't move it back either.
    let moved = sqlx::query(
        r#"INSERT INTO read_states (user_id, channel_id, last_read_at, last_read_message_id, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?3 > (SELECT at FROM read_baselines WHERE user_id = ?1)
           ON CONFLICT (user_id, channel_id) DO UPDATE SET
               last_read_at = excluded.last_read_at,
               last_read_message_id = excluded.last_read_message_id,
               updated_at = excluded.updated_at
           WHERE excluded.last_read_at > read_states.last_read_at"#,
    )
    .bind(user_id)
    .bind(channel_id)
    .bind(&created_at)
    .bind(message_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(db)
    .await?
    .rows_affected()
        > 0;
    Ok(if moved {
        Acked::Moved {
            last_read_at: created_at,
        }
    } else {
        Acked::Stayed
    })
}
/// The read state of every text channel, active thread and DM the user can read: text channels
/// (by server and position) first, then threads (oldest first), then DMs (oldest first).
/// `username` is theirs, for counting mentions. A thread is unread only for someone who follows
/// it, as the desktop shows threads; its mentions count either way.
pub async fn list(db: &SqlitePool, user_id: &str, username: &str) -> sqlx::Result<Vec<ReadState>> {
    let baseline = baseline(db, user_id).await?;
    type Row = (String, Option<String>, Option<String>);
    let texts: Vec<Row> = sqlx::query_as(
        "SELECT c.id, rs.last_read_at, rs.last_read_message_id
         FROM channels c
         JOIN memberships m ON m.server_id = c.server_id AND m.user_id = ?1
         LEFT JOIN read_states rs ON rs.user_id = ?1 AND rs.channel_id = c.id
         WHERE c.type = 'text'
         ORDER BY c.server_id, c.position, c.created_at",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let threads: Vec<(String, Option<String>, Option<String>, bool)> = sqlx::query_as(
        "SELECT t.channel_id, rs.last_read_at, rs.last_read_message_id,
                EXISTS(SELECT 1 FROM thread_members f WHERE f.thread_id = t.channel_id AND f.user_id = ?1)
         FROM threads t
         JOIN channels c ON c.id = t.channel_id
         JOIN memberships m ON m.server_id = c.server_id AND m.user_id = ?1
         LEFT JOIN read_states rs ON rs.user_id = ?1 AND rs.channel_id = t.channel_id
         WHERE t.archived_at IS NULL
         ORDER BY t.created_at",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let dms: Vec<Row> = sqlx::query_as(
        "SELECT d.id, rs.last_read_at, rs.last_read_message_id
         FROM dm_channels d
         LEFT JOIN read_states rs ON rs.user_id = ?1 AND rs.channel_id = d.id
         WHERE d.user1_id = ?1 OR d.user2_id = ?1
         ORDER BY d.created_at",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;

    let mut states = Vec::with_capacity(texts.len() + threads.len() + dms.len());
    let channels = texts
        .into_iter()
        .map(|(id, at, message)| (id, at, message, true))
        .chain(threads);
    for (channel_id, last_read_at, last_read_message_id, counts_unread) in channels {
        let since = last_read_at.as_deref().unwrap_or(&baseline);
        let unread_contents: Vec<String> = sqlx::query_scalar(
            "SELECT content FROM messages
             WHERE channel_id = ? AND created_at > ? AND sender_id != ?
             ORDER BY created_at DESC LIMIT ?",
        )
        .bind(&channel_id)
        .bind(since)
        .bind(user_id)
        .bind(MENTION_WINDOW)
        .fetch_all(db)
        .await?;
        states.push(ReadState {
            unread: counts_unread && !unread_contents.is_empty(),
            mentions: unread_contents
                .iter()
                .filter(|content| mentions(content, username))
                .count() as i64,
            channel_id,
            last_read_at,
            last_read_message_id,
        });
    }
    for (channel_id, last_read_at, last_read_message_id) in dms {
        let since = last_read_at.as_deref().unwrap_or(&baseline);
        let unread: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM dm_messages
             WHERE dm_channel_id = ? AND created_at > ? AND sender_id != ?",
        )
        .bind(&channel_id)
        .bind(since)
        .bind(user_id)
        .fetch_one(db)
        .await?;
        states.push(ReadState {
            unread: unread > 0,
            mentions: unread,
            channel_id,
            last_read_at,
            last_read_message_id,
        });
    }
    Ok(states)
}

/// [`ack`], then `read_state` to every connection of the user if the read point moved, and the
/// badge to their phones if that changed it (crate::push).
pub async fn ack_and_announce(
    state: &std::sync::Arc<crate::AppState>,
    user_id: &str,
    channel_id: &str,
    message_id: &str,
) -> Result<Acked, AckRefused> {
    let acked = ack(&state.db, user_id, channel_id, message_id).await?;
    if let Acked::Moved { last_read_at } = &acked {
        let event = crate::ws::events::ServerEvent::ReadState {
            channel_id: channel_id.to_string(),
            last_read_at: last_read_at.clone(),
            last_read_message_id: message_id.to_string(),
        };
        state.gateway.send_to_user(user_id, &event).await;
        let read = crate::push::Read {
            channel_id: channel_id.to_string(),
            last_read_at: last_read_at.clone(),
        };
        crate::push::Push::badge_changed(state, user_id, Some(read));
    }
    Ok(acked)
}

/// The user's badge, as the desktop's badges count: their mentions in every text channel and
/// thread, except where mentions are muted (a thread follows its channel's and that channel's
/// category's mutes), and every unread message of their DMs.
pub async fn badge(db: &SqlitePool, user_id: &str, username: &str) -> sqlx::Result<i64> {
    let (settings, _) = crate::notification_settings::load(db, user_id).await?;
    // Each text channel and thread the user can read, with the channel and category whose mention
    // mutes it follows. DMs aren't among them.
    let places: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT c.id, own.id, own.parent_id
         FROM channels c
         JOIN memberships m ON m.server_id = c.server_id AND m.user_id = ?
         LEFT JOIN threads t ON t.channel_id = c.id
         JOIN channels own ON own.id = COALESCE(t.parent_channel_id, c.id)",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let muted: HashSet<String> = places
        .into_iter()
        .filter(|(_, channel, category)| settings.mentions_muted(channel, category.as_deref()))
        .map(|(id, _, _)| id)
        .collect();
    Ok(list(db, user_id, username)
        .await?
        .iter()
        .filter(|state| !muted.contains(&state.channel_id))
        .map(|state| state.mentions)
        .sum())
}

#[cfg(test)]
mod tests {
    use super::mentions;

    #[test]
    fn mentions_are_the_desktops() {
        // src/lib/__tests__/notifications.test.ts
        assert!(!mentions("hello", "alice"));
        assert!(mentions("hi @alice!", "alice"));
        assert!(mentions("@everyone look", "alice"));
        assert!(mentions("@here look", "alice"));
        assert!(!mentions("email bob@alice.com", "alice"));
        // Any case, on its own between other characters.
        assert!(mentions("@ALICE", "alice"));
        assert!(mentions("@Alice", "ALICE"));
        assert!(mentions("(@alice)", "alice"));
        assert!(mentions("@alice-bob", "alice"));
        assert!(mentions("@EveryOne", "alice"));
        assert!(mentions("é@alice", "alice"));
        assert!(mentions("@alice…", "alice"));
        assert!(!mentions("@alices", "alice"));
        assert!(!mentions("@alice_", "alice"));
        assert!(!mentions("a@everyone", "alice"));
        assert!(!mentions("_@here", "alice"));
        assert!(!mentions("@everyones", "alice"));
        assert!(!mentions("@", "alice"));
        assert!(!mentions("@ali", "alice"));
        // Hyphenated names, as usernames may be.
        assert!(mentions("ping @a-b now", "a-b"));
        assert!(mentions("@a-b-c", "a-b"));
        assert!(!mentions("@a-bc", "a-b"));
    }
}
