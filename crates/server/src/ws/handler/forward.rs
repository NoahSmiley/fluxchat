//! Forwarding, as Discord does it: the forward is a new message by the forwarder that holds a
//! snapshot of the original (its text, files and embeds as they were) and where it came from. Its
//! own `content` is that text with every mention defused, so search finds it, older clients show
//! it, and nobody is pinged again; clients show the snapshot.
//!
//! - A channel message goes into a text channel of the same server (the same channel too), with
//!   the server's own snapshot. Its files are the forward's own: new attachment rows whose files
//!   are hard links to the original's, so the forward keeps them when the original is deleted.
//! - A direct message goes into any text channel the forwarder reads, with the snapshot the
//!   forwarder's app gives, since the server can't read a DM. It checks only that the message is in
//!   one of the forwarder's DMs, and keeps the snapshot as told (docs/E2EE.md, "Forwarding").
//! - Forwards into a DM never come here: the sender's app seals them like any DM.

use std::path::Path;
use std::sync::Arc;

use sqlx::SqlitePool;

use super::chat::send_error;
use super::Connection;
use crate::membership;
use crate::models::{Attachment, Forward, ForwardedFile, Message, Told};
use crate::routes::files::stored_path;
use crate::validation::{is_username_char, validate_message_content};
use crate::ws::events::{ForwardSnapshot, ServerEvent};
use crate::AppState;

/// A forward's snapshot and files, or why it can't be made.
type Made = Result<(Forward, Vec<Attachment>), &'static str>;

/// Whether the message is a forward, which can't be edited.
pub(super) async fn is_forward(db: &SqlitePool, message_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT forward IS NOT NULL FROM messages WHERE id = ?")
        .bind(message_id)
        .fetch_optional(db)
        .await
        .map(|forward| forward.unwrap_or(false))
}

/// `text` with a word joiner after every `@` that starts a mention (`@name`, `@everyone`,
/// `@here`), as reply quotes have (composeReply in the client), so it mentions no one.
fn defuse_mentions(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '@' && chars.peek().copied().is_some_and(is_username_char) {
            out.push('\u{2060}');
        }
    }
    out
}

/// Forwards `message_id` into `channel_id` and sends the forward there as a new message. A direct
/// message comes with the `snapshot` of it the forwarder's app gives.
pub(super) async fn forward_message(
    state: &Arc<AppState>,
    conn: &Connection,
    message_id: String,
    channel_id: String,
    snapshot: Option<ForwardSnapshot>,
) -> sqlx::Result<()> {
    let db = &state.db;
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let source: Option<Message> = sqlx::query_as("SELECT * FROM messages WHERE id = ?")
        .bind(&message_id)
        .fetch_optional(db)
        .await?;
    let made = match source {
        Some(source) => from_channel(state, &conn.user.id, source, &channel_id, &id, &now).await?,
        None => from_dm(db, &conn.user.id, &message_id, &channel_id, snapshot).await?,
    };
    let (forward, files) = match made {
        Ok(made) => made,
        Err(refusal) => {
            send_error(state, conn, refusal).await;
            return Ok(());
        }
    };
    let upload_dir = &state.config.upload_dir;
    let message = Message {
        id,
        channel_id: channel_id.clone(),
        sender_id: conn.user.id.clone(),
        content: defuse_mentions(&forward.content),
        created_at: now,
        edited_at: None,
        embeds: None,
        suppress_embeds: false,
        pinned_at: None,
        pinned_by: None,
        forward: Some(forward),
        poll: None,
    };
    if let Err(e) = store(db, &message, &files).await {
        tracing::error!("Forwarding {message_id} to {channel_id}: {e}");
        for file in &files {
            let _ = tokio::fs::remove_file(stored_path(upload_dir, &file.id, &file.filename)).await;
        }
        send_error(state, conn, "Failed to forward message").await;
        return Ok(());
    }

    // A forward notifies as any message does (its mentions were defused, so it pings nobody).
    crate::push::Push::channel_message(state, &message);
    let event = ServerEvent::Message {
        message: Box::new(message),
        attachments: files,
        nonce: None,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

/// A channel message the user reads: the server's own snapshot, with copies of its files made for
/// the forward `id`.
async fn from_channel(
    state: &AppState,
    user_id: &str,
    source: Message,
    destination: &str,
    id: &str,
    now: &str,
) -> sqlx::Result<Made> {
    let db = &state.db;
    if membership::can_access_channel(db, user_id, &source.channel_id).await? != Some(true) {
        return Ok(Err("Not a member of this server"));
    }
    if let Some(refusal) = destination_refusal(db, user_id, destination, Some(&source.channel_id)).await? {
        return Ok(Err(refusal));
    }
    let originals: Vec<Attachment> = sqlx::query_as("SELECT * FROM attachments WHERE message_id = ?")
        .bind(&source.id)
        .fetch_all(db)
        .await?;
    let files = copy_files(&state.config.upload_dir, id, now, &originals).await;
    let attachments = files.iter().map(ForwardedFile::from).collect();
    let forward = match source.forward {
        // A forward of a forward: the first original, with this forward's own copies of its files.
        Some(first) => Forward {
            attachments,
            ..first
        },
        None => Forward {
            message_id: source.id,
            channel_id: source.channel_id,
            author_id: source.sender_id,
            content: source.content,
            created_at: source.created_at,
            edited_at: source.edited_at,
            attachments,
            embeds: source.embeds,
            told: None,
        },
    };
    Ok(Ok((forward, files)))
}

/// A direct message in one of the user's DMs: what the forwarder's app says it was, kept as told.
/// The server knows only who sent it, which it keeps as `author_id`.
async fn from_dm(
    db: &SqlitePool,
    user_id: &str,
    message_id: &str,
    destination: &str,
    snapshot: Option<ForwardSnapshot>,
) -> sqlx::Result<Made> {
    let dm: Option<(String, String)> = sqlx::query_as(
        "SELECT m.dm_channel_id, m.sender_id FROM dm_messages m JOIN dm_channels d ON d.id = m.dm_channel_id
         WHERE m.id = ? AND ? IN (d.user1_id, d.user2_id)",
    )
    .bind(message_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    let Some((dm_channel_id, sender_id)) = dm else {
        return Ok(Err("Message not found"));
    };
    // Only the app can read it: without its account of the message there is nothing to forward.
    let Some(snapshot) = snapshot else {
        return Ok(Err("Messages in direct messages can't be forwarded"));
    };
    if let Some(refusal) = destination_refusal(db, user_id, destination, None).await? {
        return Ok(Err(refusal));
    }
    if !fits(&snapshot) {
        return Ok(Err("That message can't be forwarded"));
    }
    let forward = Forward {
        message_id: message_id.to_string(),
        channel_id: dm_channel_id,
        author_id: sender_id,
        content: snapshot.content,
        created_at: snapshot.created_at,
        edited_at: None,
        attachments: Vec::new(),
        embeds: None,
        told: Some(Told {
            author_name: snapshot.author_name,
            place: snapshot.place,
        }),
    };
    Ok(Ok((forward, Vec::new())))
}

/// An app's account of a direct message holds what a message may: text within the limit, a name,
/// a channel's name and a time.
fn fits(snapshot: &ForwardSnapshot) -> bool {
    let name = |text: &str, most: usize| !text.trim().is_empty() && text.chars().count() <= most;
    validate_message_content(&snapshot.content).is_ok()
        && name(&snapshot.author_name, 64)
        && snapshot.place.as_deref().is_none_or(|place| name(place, 100))
        && snapshot.created_at.len() <= 64
        && chrono::DateTime::parse_from_rfc3339(&snapshot.created_at).is_ok()
}

/// Why the user can't forward into `destination`, if they can't: it must be a text channel they
/// read, in the same server as the `source` channel when there is one.
async fn destination_refusal(
    db: &SqlitePool,
    user_id: &str,
    destination: &str,
    source: Option<&str>,
) -> sqlx::Result<Option<&'static str>> {
    let place: Option<(String, String)> =
        sqlx::query_as("SELECT server_id, type FROM channels WHERE id = ?")
            .bind(destination)
            .fetch_optional(db)
            .await?;
    let Some((server_id, kind)) = place else {
        return Ok(Some("Channel not found"));
    };
    if membership::can_access_channel(db, user_id, destination).await? != Some(true) {
        return Ok(Some("Not a member of this server"));
    }
    if let Some(source) = source {
        let source_server: Option<String> =
            sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
                .bind(source)
                .fetch_optional(db)
                .await?;
        if source_server.as_deref() != Some(server_id.as_str()) {
            return Ok(Some("You can only forward to a channel in the same server"));
        }
    }
    if kind != "text" {
        return Ok(Some("You can only forward to a text channel"));
    }
    Ok(None)
}

/// The forward's own attachments: a new row's worth for each of the original's files, whose file
/// is a hard link to the original's (a copy where the file system can't link). A file missing on
/// disk is left out.
async fn copy_files(
    upload_dir: &str,
    message_id: &str,
    now: &str,
    originals: &[Attachment],
) -> Vec<Attachment> {
    let mut copies = Vec::with_capacity(originals.len());
    for original in originals {
        let id = uuid::Uuid::new_v4().to_string();
        let from = stored_path(upload_dir, &original.id, &original.filename);
        let to = stored_path(upload_dir, &id, &original.filename);
        if let Err(e) = link_or_copy(&from, &to).await {
            tracing::warn!("Forwarding the file {}: {e}", from.display());
            continue;
        }
        copies.push(Attachment {
            id,
            message_id: Some(message_id.to_string()),
            created_at: now.to_string(),
            ..original.clone()
        });
    }
    copies
}

async fn link_or_copy(from: &Path, to: &Path) -> std::io::Result<()> {
    match tokio::fs::hard_link(from, to).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            tokio::fs::copy(from, to).await.map(drop)
        }
        linked => linked,
    }
}

/// Saves the forward, indexes its text for search and adds its attachments, in one transaction.
async fn store(db: &SqlitePool, message: &Message, files: &[Attachment]) -> sqlx::Result<()> {
    let forward = message
        .forward
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    let mut tx = db.begin().await?;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at, forward) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(&message.channel_id)
    .bind(&message.sender_id)
    .bind(&message.content)
    .bind(&message.created_at)
    .bind(forward)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&message.id)
        .bind(&message.content)
        .execute(&mut *tx)
        .await?;
    for file in files {
        sqlx::query(
            "INSERT INTO attachments (id, message_id, uploader_id, filename, content_type, size, created_at, width, height)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&file.id)
        .bind(&file.message_id)
        .bind(&file.uploader_id)
        .bind(&file.filename)
        .bind(&file.content_type)
        .bind(file.size)
        .bind(&file.created_at)
        .bind(file.width)
        .bind(file.height)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::defuse_mentions;

    #[test]
    fn mentions_are_defused_and_other_at_signs_kept() {
        assert_eq!(
            defuse_mentions("@everyone look, @here too, ping @tim_2 and @-x"),
            "@\u{2060}everyone look, @\u{2060}here too, ping @\u{2060}tim_2 and @\u{2060}-x"
        );
        assert_eq!(defuse_mentions("mail me @ home, or a@ b"), "mail me @ home, or a@ b");
        // Already defused (a reply quote's): left as it is.
        assert_eq!(defuse_mentions("> @\u{2060}noah: hi"), "> @\u{2060}noah: hi");
    }
}
