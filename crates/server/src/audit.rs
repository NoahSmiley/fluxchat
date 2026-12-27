//! The audit log: what the owner and admins did to a server (docs/ARCHITECTURE.md, "Moderation").
//!
//! A route calls [`record`] once its change has succeeded. Recording never fails the action: an
//! error is logged and the action stands. Entries are kept for [`RETENTION_DAYS`] days, and
//! [`spawn_sweeper`] deletes older ones at startup and every few hours.
//!
//! Not recorded: what anyone may do, and what happens on its own. Any member may open a room and
//! runs the one they open, so a room's runner creating, renaming, locking or closing it is not
//! recorded, nor are empty rooms cleaned up; an admin changing or deleting a room someone else
//! runs is. Threads go the same way: anyone may start one and rename their own, and quiet ones
//! archive themselves; an admin renaming or deleting someone else's is recorded. So is an admin
//! ending someone else's poll, not an author ending their own.

use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::models::Channel;
use crate::threads::Thread;

/// How long entries are kept. The audit log page says so.
pub const RETENTION_DAYS: i64 = 90;

/// How often entries past [`RETENTION_DAYS`] are swept, after the sweep at startup.
const SWEEP_EVERY: Duration = Duration::from_secs(6 * 3600);

/// The sweep, per server: SQLite starts at each server's oldest entry in the listing index
/// (`idx_audit_log_server_time`) instead of reading the table.
const SWEEP: &str =
    "DELETE FROM audit_log WHERE server_id IN (SELECT id FROM servers) AND created_at < ?";

/// What was done. The names are what the table holds, clients get and filters take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// `details`: `from` and `to`, the roles.
    MemberRoleUpdate,
    /// `details`: `role`, the one they had.
    MemberRemove,
    /// An admin moved someone into another room. `details`: `fromId`, `from`, `toId`, `to`.
    MemberMove,
    /// Server mute or deafen set or lifted (crate::voice_moderation). `details`: what changed, each
    /// as `{ "from", "to" }`: `muted`, `deafened`.
    MemberVoice,
    /// An admin set or cleared someone else's nickname (people changing their own aren't recorded).
    /// `details`: `from` and `to`, each the nickname or null.
    MemberNickname,
    /// A code that lets a member choose a new password (crate::account_codes): whoever holds it can
    /// sign in as them.
    MemberPasswordCode,
    /// An invite code. Target `invite`, named by its note, if it has one. Never the code.
    InviteCreate,
    /// An unused code, cancelled: named by its note, or whose password it was for. `details`:
    /// `kind`, `invite` or `reset`.
    CodeCancel,
    /// A channel, voice channel or category (never a room or a thread). `details`: `parent`, the
    /// category it was made in, if any.
    ChannelCreate,
    /// `details`: what changed, each as `{ "from", "to" }`: `name`, `bitrate` (bits per second),
    /// `locked`, `voiceServer` (by name, null for the default). A thread's (target `thread`, see [`record_thread`]) also has `channel`, the
    /// channel it is in.
    ChannelUpdate,
    /// `details`: `channels`, the names of the channels a deleted category took with it, or a
    /// thread's `channel`.
    ChannelDelete,
    /// One entry per reorder. Target `channels`; `details`: `moved`, how many changed place.
    ChannelReorder,
    /// Someone else's message. Target `message`, named after its author; `details`: `authorId`,
    /// `channelId`, `channel`, and `inThread` when that is a thread. Never what it said.
    MessageDelete,
    /// Pinning and unpinning a message, recorded like [`Action::MessageDelete`].
    MessagePin,
    MessageUnpin,
    /// Ending someone else's poll before its time, recorded like [`Action::MessageDelete`]: the
    /// question is the message's text, so it isn't kept either.
    PollEnd,
    EmojiCreate,
    EmojiDelete,
    /// Target `sticker`; an update's `details` hold what changed, `name` as `{ "from", "to" }`.
    StickerCreate,
    StickerUpdate,
    StickerDelete,
    /// `details`: `emoji`, if it has one.
    SoundCreate,
    /// `details`: what changed, each as `{ "from", "to" }`: `name`, `emoji`, `volume` (0 to 1).
    SoundUpdate,
    SoundDelete,
    /// `details`: what changed, each as `{ "from", "to" }`: `name`, `threadCleanup` (true or false),
    /// `voiceServer` (by name, null for none chosen).
    ServerUpdate,
}

impl Action {
    pub const ALL: [Action; 25] = [
        Action::MemberRoleUpdate,
        Action::MemberRemove,
        Action::MemberMove,
        Action::MemberVoice,
        Action::MemberNickname,
        Action::MemberPasswordCode,
        Action::InviteCreate,
        Action::CodeCancel,
        Action::ChannelCreate,
        Action::ChannelUpdate,
        Action::ChannelDelete,
        Action::ChannelReorder,
        Action::MessageDelete,
        Action::MessagePin,
        Action::MessageUnpin,
        Action::PollEnd,
        Action::EmojiCreate,
        Action::EmojiDelete,
        Action::StickerCreate,
        Action::StickerUpdate,
        Action::StickerDelete,
        Action::SoundCreate,
        Action::SoundUpdate,
        Action::SoundDelete,
        Action::ServerUpdate,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Action::MemberRoleUpdate => "member_role_update",
            Action::MemberRemove => "member_remove",
            Action::MemberMove => "member_move",
            Action::MemberVoice => "member_voice",
            Action::MemberNickname => "member_nickname",
            Action::MemberPasswordCode => "member_password_code",
            Action::InviteCreate => "invite_create",
            Action::CodeCancel => "code_cancel",
            Action::ChannelCreate => "channel_create",
            Action::ChannelUpdate => "channel_update",
            Action::ChannelDelete => "channel_delete",
            Action::ChannelReorder => "channel_reorder",
            Action::MessageDelete => "message_delete",
            Action::MessagePin => "message_pin",
            Action::MessageUnpin => "message_unpin",
            Action::PollEnd => "poll_end",
            Action::EmojiCreate => "emoji_create",
            Action::EmojiDelete => "emoji_delete",
            Action::StickerCreate => "sticker_create",
            Action::StickerUpdate => "sticker_update",
            Action::StickerDelete => "sticker_delete",
            Action::SoundCreate => "sound_create",
            Action::SoundUpdate => "sound_update",
            Action::SoundDelete => "sound_delete",
            Action::ServerUpdate => "server_update",
        }
    }

    pub fn parse(name: &str) -> Option<Action> {
        Action::ALL
            .into_iter()
            .find(|action| action.as_str() == name)
    }
}

/// What an action was done to: its kind (`member`, `channel`, `voice_channel`, `category`,
/// `room`, `thread`, `channels`, `message`, `emoji`, `sticker`, `sound`, `invite`, `server`), its id and its
/// name at the time.
#[derive(Debug, Clone, Copy)]
pub struct Target<'a> {
    pub kind: &'a str,
    pub id: Option<&'a str>,
    pub name: Option<&'a str>,
}

impl<'a> Target<'a> {
    pub fn new(kind: &'a str, id: &'a str, name: &'a str) -> Self {
        Self {
            kind,
            id: Some(id),
            name: Some(name),
        }
    }

    /// A channel, by its kind: a category, a room, a voice channel, or a channel.
    pub fn channel(channel: &'a Channel) -> Self {
        Self::new(channel_kind(channel), &channel.id, &channel.name)
    }
}

pub fn channel_kind(channel: &Channel) -> &'static str {
    match channel.channel_type.as_str() {
        "category" => "category",
        "voice" if channel.is_room == 1 => "room",
        "voice" => "voice_channel",
        _ => "channel",
    }
}

/// Whether `user_id` runs the room (it is theirs to change, and nobody needs to hear of it).
pub fn runs_room(channel: &Channel, user_id: &str) -> bool {
    channel.is_room == 1 && channel.creator_id.as_deref() == Some(user_id)
}

/// Adds `{ "from", "to" }` under `key` to `changes`, if the value changed.
pub fn change<T: PartialEq + Into<Value>>(changes: &mut Changes, key: &str, from: T, to: T) {
    if from != to {
        changes.insert(key.into(), json!({ "from": from.into(), "to": to.into() }));
    }
}

/// What an edit changed, as `details`.
pub type Changes = serde_json::Map<String, Value>;

/// The time as the table keeps it: UTC with microseconds, always the same width.
pub fn timestamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Micros, true)
}

/// Records that `actor_id` did `action` to `target` in the server. Call it once the change has
/// succeeded; a failure is logged and never fails the action. `details` is a JSON object, or
/// `None`.
pub async fn record(
    db: &SqlitePool,
    server_id: &str,
    actor_id: &str,
    action: Action,
    target: Target<'_>,
    details: Option<Value>,
) {
    let recorded = sqlx::query(
        "INSERT INTO audit_log (server_id, actor_id, action, target_type, target_id, target_name, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(server_id)
    .bind(actor_id)
    .bind(action.as_str())
    .bind(target.kind)
    .bind(target.id)
    .bind(target.name)
    .bind(details.map(|d| d.to_string()))
    .bind(timestamp(Utc::now()))
    .execute(db)
    .await;
    if let Err(e) = recorded {
        tracing::error!(
            "Recording {} by {actor_id} in {server_id}: {e}",
            action.as_str()
        );
    }
}

/// Where a message is, for its record: its server, its channel's name, whether that is a thread,
/// and its author's name.
type MessagePlace = (String, String, bool, Option<String>);

/// Records an action on someone's message (deleted by an admin, pinned, unpinned, its poll ended):
/// its author by name and its channel or thread, never what it said.
pub async fn record_message(
    db: &SqlitePool,
    actor_id: &str,
    action: Action,
    message_id: &str,
    author_id: &str,
    channel_id: &str,
) {
    let found: sqlx::Result<Option<MessagePlace>> = sqlx::query_as(
        r#"SELECT c.server_id, c.name, c.type = 'thread', (SELECT username FROM "user" WHERE id = ?)
           FROM channels c WHERE c.id = ?"#,
    )
    .bind(author_id)
    .bind(channel_id)
    .fetch_optional(db)
    .await;
    let (server_id, channel, in_thread, author) = match found {
        Ok(Some(found)) => found,
        Ok(None) => {
            tracing::warn!(
                "Recording {}: channel {channel_id} is gone",
                action.as_str()
            );
            return;
        }
        Err(e) => {
            tracing::error!("Recording {} by {actor_id}: {e}", action.as_str());
            return;
        }
    };
    let target = Target {
        kind: "message",
        id: Some(message_id),
        name: author.as_deref(),
    };
    let mut details = json!({ "authorId": author_id, "channelId": channel_id, "channel": channel });
    if in_thread {
        details["inThread"] = true.into();
    }
    record(db, &server_id, actor_id, action, target, Some(details)).await;
}

/// Records an admin renaming or deleting a thread someone else started (anyone may start one,
/// and change their own), as it was before: target `thread`, with the channel it is in as
/// `channel` in `details`.
pub async fn record_thread(
    db: &SqlitePool,
    actor_id: &str,
    action: Action,
    thread: &Thread,
    mut details: Changes,
) {
    let channel: Option<String> = sqlx::query_scalar("SELECT name FROM channels WHERE id = ?")
        .bind(&thread.parent_channel_id)
        .fetch_optional(db)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("Naming the channel of thread {}: {e}", thread.id);
            None
        });
    if let Some(channel) = channel {
        details.insert("channel".into(), channel.into());
    }
    let target = Target::new("thread", &thread.id, &thread.name);
    let details = Some(details.into());
    record(db, &thread.server_id, actor_id, action, target, details).await;
}

/// Deletes the entries older than [`RETENTION_DAYS`] and returns how many went.
pub async fn sweep(db: &SqlitePool) -> sqlx::Result<u64> {
    let cutoff = timestamp(Utc::now() - chrono::Duration::days(RETENTION_DAYS));
    Ok(sqlx::query(SWEEP)
        .bind(cutoff)
        .execute(db)
        .await?
        .rows_affected())
}

/// Sweeps now, then every few hours for as long as the server runs.
pub fn spawn_sweeper(db: SqlitePool) {
    tokio::spawn(async move {
        // The first tick is immediate: the sweep at startup.
        let mut every = tokio::time::interval(SWEEP_EVERY);
        loop {
            every.tick().await;
            match sweep(&db).await {
                Ok(0) => {}
                Ok(removed) => tracing::info!(
                    "Removed {removed} audit log entries older than {RETENTION_DAYS} days"
                ),
                Err(e) => tracing::warn!("Sweeping the audit log: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_names_round_trip() {
        for action in Action::ALL {
            assert_eq!(Action::parse(action.as_str()), Some(action));
        }
        assert_eq!(Action::parse("message_delete"), Some(Action::MessageDelete));
        assert_eq!(Action::parse("drop_table"), None);
    }

    #[test]
    fn timestamps_sort_as_text() {
        let at = |s: &str| timestamp(DateTime::parse_from_rfc3339(s).unwrap().to_utc());
        assert_eq!(at("2026-12-07T10:00:00Z"), "2026-12-07T10:00:00.000000Z");
        assert!(at("2026-12-07T10:00:00Z") < at("2026-12-07T10:00:00.5Z"));
        assert!(at("2026-12-07T09:59:59.999999Z") < at("2026-12-07T10:00:00Z"));
    }

    #[test]
    fn only_what_changed_is_kept() {
        let mut changes = Changes::new();
        change(&mut changes, "name", "general", "lobby");
        change(&mut changes, "locked", false, false);
        change(&mut changes, "bitrate", None, Some(96_000));
        assert_eq!(
            Value::Object(changes),
            json!({ "name": { "from": "general", "to": "lobby" }, "bitrate": { "from": null, "to": 96_000 } })
        );
    }

    /// The sweep is one statement that reads the listing index from each server's oldest entry,
    /// never the whole table.
    #[tokio::test]
    async fn the_sweep_uses_the_index() {
        let db = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        crate::db::migrate(&db).await.unwrap();
        let plan: Vec<String> = sqlx::query(&format!("EXPLAIN QUERY PLAN {SWEEP}"))
            .bind("2026-01-01")
            .fetch_all(&db)
            .await
            .unwrap()
            .iter()
            .map(|row| sqlx::Row::get::<String, _>(row, "detail"))
            .collect();
        assert!(
            plan.iter()
                .any(|step| step.starts_with("SEARCH audit_log USING")
                    && step.contains(
                        "INDEX idx_audit_log_server_time (server_id=? AND created_at<?)"
                    )),
            "{plan:?}"
        );
        assert!(
            !plan.iter().any(|step| step.starts_with("SCAN audit_log")),
            "{plan:?}"
        );
    }
}
