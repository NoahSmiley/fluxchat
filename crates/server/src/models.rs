use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, FromRow, SqlitePool};

/// Messages in a page.
const PAGE_SIZE: usize = 50;
/// Messages in a page of what came after a time (catching up).
const CATCH_UP_SIZE: usize = 100;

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

    /// The up to 100 of `table`'s rows whose `column` is `id` that are newer than `after`, oldest
    /// first. `cursor` is then the newest one's timestamp, to pass as the next `after`, and
    /// `has_more` says newer ones remain.
    pub async fn load_after(
        db: &SqlitePool,
        (table, column, id): (&str, &str, &str),
        after: &str,
        created_at: impl Fn(&T) -> &str,
    ) -> sqlx::Result<Self> {
        let sql = format!(
            "SELECT * FROM {table} WHERE {column} = ? AND created_at > ? ORDER BY created_at ASC LIMIT {}",
            CATCH_UP_SIZE + 1
        );
        let mut rows: Vec<T> = sqlx::query_as(&sql)
            .bind(id)
            .bind(after)
            .fetch_all(db)
            .await?;
        let has_more = rows.len() > CATCH_UP_SIZE;
        rows.truncate(CATCH_UP_SIZE);
        Ok(Self {
            cursor: rows.last().map(|row| created_at(row).to_string()),
            items: rows,
            has_more,
        })
    }
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub channel_id: String,
    pub sender_id: String,
    pub content: String,
    pub created_at: String,
    pub edited_at: Option<String>,
    /// The link embeds, once unfurled; absent until then (clients then ask per link).
    #[sqlx(json(nullable))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embeds: Option<Vec<serde_json::Value>>,
    /// The author removed the embeds.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub suppress_embeds: bool,
    /// When an admin pinned it, and who; absent while it isn't pinned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_by: Option<String>,
    /// A forward's copy of the original; `content` then holds its text with the mentions defused.
    #[sqlx(json(nullable))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forward: Option<Forward>,
    /// The poll the message is, as the person it goes to may see it (crate::polls::attach).
    /// Left out until attached, so a list that never attaches polls shows none, never results.
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poll: Option<crate::polls::PollView>,
}

/// The most messages a channel can have pinned.
pub const MAX_PINS: i64 = 50;

/// What a forward holds of the message it forwards (Discord's message snapshot): its text,
/// files and embeds as they were, and where it came from. A forward of a forward holds the
/// first original.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub message_id: String,
    pub channel_id: String,
    pub author_id: String,
    pub content: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<String>,
    /// The forward's own copies of the files, which outlive the original.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ForwardedFile>,
    /// Its link embeds; absent if none had been unfurled yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embeds: Option<Vec<serde_json::Value>>,
    /// A message from a direct message, which the server can't read: the forwarder's app told it
    /// what it said, who wrote it and where (`message_id` and `channel_id` are the DM's). Apps show
    /// it as the forwarder's word.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub told: Option<Told>,
}

/// Who wrote a forwarded direct message and where, as the forwarder's app gave it: names, not ids.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Told {
    pub author_name: String,
    /// The channel it was first written in, when it was a forward of a channel message itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
}

/// A file in a forward: one of the forward's own attachments, as clients show it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedFile {
    pub id: String,
    pub filename: String,
    pub content_type: String,
    pub size: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<i64>,
}

impl From<&Attachment> for ForwardedFile {
    fn from(a: &Attachment) -> Self {
        Self {
            id: a.id.clone(),
            filename: a.filename.clone(),
            content_type: a.content_type.clone(),
            size: a.size,
            width: a.width,
            height: a.height,
        }
    }
}

/// A channel message as history gives it: the message, with its attachments when it has any.
#[derive(Debug, Serialize)]
pub struct MessageWithAttachments {
    #[serde(flatten)]
    pub message: Message,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    /// The thread it started (crate::threads), on history pages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread: Option<crate::threads::Thread>,
}

/// Pairs each message with its attachments, loaded in one query.
pub async fn with_attachments(
    db: &SqlitePool,
    messages: Vec<Message>,
) -> sqlx::Result<Vec<MessageWithAttachments>> {
    let mut by_message: std::collections::HashMap<String, Vec<Attachment>> =
        std::collections::HashMap::new();
    if !messages.is_empty() {
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM attachments WHERE message_id IN (",
        );
        let mut ids = query.separated(", ");
        for message in &messages {
            ids.push_bind(&message.id);
        }
        ids.push_unseparated(")");
        for attachment in query.build_query_as::<Attachment>().fetch_all(db).await? {
            if let Some(message_id) = attachment.message_id.clone() {
                by_message.entry(message_id).or_default().push(attachment);
            }
        }
    }

    Ok(messages
        .into_iter()
        .map(|message| MessageWithAttachments {
            attachments: by_message.remove(&message.id).unwrap_or_default(),
            message,
            thread: None,
        })
        .collect())
}

/// One channel message with its attachments (and its poll, as `viewer` may see it), if it exists.
pub async fn message_with_attachments(
    db: &SqlitePool,
    message_id: &str,
    viewer: &str,
) -> sqlx::Result<Option<MessageWithAttachments>> {
    let message: Option<Message> = sqlx::query_as("SELECT * FROM messages WHERE id = ?")
        .bind(message_id)
        .fetch_optional(db)
        .await?;
    let Some(message) = message else {
        return Ok(None);
    };
    let mut messages = vec![message];
    crate::polls::attach(db, viewer, &mut messages).await?;
    Ok(with_attachments(db, messages).await?.pop())
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub id: String,
    pub message_id: String,
    pub user_id: String,
    pub emoji: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DmMessage {
    pub id: String,
    pub dm_channel_id: String,
    pub sender_id: String,
    pub ciphertext: String,
    pub mls_epoch: i64,
    pub created_at: String,
    /// Sent by a sign-in that isn't one of the account's computers after the account set up its
    /// DM keys: an old app (0.6), whose messages nobody can open. The apps say so when they can't
    /// read one. Only sent when true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub from_old_app: bool,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub message_id: Option<String>,
    pub uploader_id: String,
    pub filename: String,
    pub content_type: String,
    pub size: i64,
    pub created_at: String,
    /// An image's pixel size as shown (EXIF orientation applied), when the server could read it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub name: String,
    pub owner_id: String,
    pub created_at: String,
    /// Old threads are cleaned up automatically (crate::threads::clean_up); admins turn it off.
    pub thread_cleanup: bool,
    /// The voice server calls go on by default (crate::voice_servers); null: the first.
    pub voice_server: Option<String>,
    /// The server rooms' music comes from by default (crate::music::remote); null: this one.
    pub music_server: Option<String>,
    /// The server that sends the uploads people open (routes::files::servers); null: this one.
    pub file_server: Option<String>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ServerWithRole {
    pub id: String,
    pub name: String,
    pub owner_id: String,
    pub created_at: String,
    pub thread_cleanup: bool,
    pub voice_server: Option<String>,
    pub music_server: Option<String>,
    pub file_server: Option<String>,
    pub role: String,
}

/// A text, voice or category channel. Rooms are voice channels that any
/// member can create; they are deleted once they have been empty for a while.
/// A database may still hold `game` channels, which could be made in early
/// 2026; they are served like any other.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub server_id: String,
    pub name: String,
    #[serde(rename = "type")]
    #[sqlx(rename = "type")]
    pub channel_type: String,
    pub bitrate: Option<i64>,
    pub parent_id: Option<String>,
    pub position: i64,
    pub is_room: i64,
    pub creator_id: Option<String>,
    pub is_locked: i64,
    pub created_at: String,
    /// The voice server admins chose for its calls (crate::voice_servers); null: the default.
    pub voice_server: Option<String>,
    /// The server admins chose for its music (crate::music::remote); null: the default.
    pub music_server: Option<String>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MemberWithUser {
    pub user_id: String,
    pub server_id: String,
    pub role: String,
    pub joined_at: String,
    pub username: String,
    pub image: Option<String>,
    pub banner_css: Option<String>,
    /// What this server calls them instead of their username; left out when they have none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceParticipant {
    pub user_id: String,
    pub username: String,
    /// A moderator muted them (crate::voice_moderation); left out when not.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub server_muted: bool,
    /// A moderator deafened them; left out when not.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub server_deafened: bool,
}

/// SQL selecting `intro_sound_url` and `exit_sound_url`, the paths clients fetch
/// a user's voice join/leave sounds from, for the user aliased `u`. Needs
/// [`SOUND_URL_JOINS`] in the FROM clause.
pub const SOUND_URL_COLUMNS: &str =
    "'/files/' || intro_sound.id || '/' || intro_sound.filename AS intro_sound_url, \
     '/files/' || exit_sound.id || '/' || exit_sound.filename AS exit_sound_url";

pub const SOUND_URL_JOINS: &str =
    "LEFT JOIN attachments intro_sound ON intro_sound.id = u.intro_sound_attachment_id \
     LEFT JOIN attachments exit_sound ON exit_sound.id = u.exit_sound_attachment_id";
