//! Forwarding a channel message into a text channel of the same server (the same channel too), as
//! Discord does: the forward is a new message by the forwarder that holds a snapshot of the
//! original (its text, files and embeds as they were) and where it came from. Its own `content` is
//! that text with every mention defused, so search finds it, older clients show it, and nobody is
//! pinged again; clients show the snapshot. Its files are its own: new attachment rows whose files
//! are hard links to the original's, so the forward keeps them when the original is deleted.
//!
//! Direct messages are left out until the DM key branch lands: a forward into a DM would have to
//! be sealed by the sender's app (the server can't write into a DM), and one out of a DM would hand
//! the server the decrypted text.

use std::path::Path;
use std::sync::Arc;

use sqlx::SqlitePool;

use super::chat::send_error;
use super::Connection;
use crate::membership;
use crate::models::{Attachment, Forward, ForwardedFile, Message};
use crate::routes::files::stored_path;
use crate::validation::is_username_char;
use crate::ws::events::ServerEvent;
use crate::AppState;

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

/// Forwards `message_id` into `channel_id` and sends the forward there as a new message.
pub(super) async fn forward_message(
    state: &Arc<AppState>,
    conn: &Connection,
    message_id: String,
    channel_id: String,
) -> sqlx::Result<()> {
    let db = &state.db;
    let source: Option<Message> = sqlx::query_as("SELECT * FROM messages WHERE id = ?")
        .bind(&message_id)
        .fetch_optional(db)
        .await?;
    let Some(source) = source else {
        let in_dm: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM dm_messages WHERE id = ?)")
                .bind(&message_id)
                .fetch_one(db)
                .await?;
        let refusal = if in_dm {
            "Messages in direct messages can't be forwarded"
        } else {
            "Message not found"
        };
        send_error(state, conn, refusal).await;
        return Ok(());
    };
    if let Some(refusal) = refusal(db, &conn.user.id, &source.channel_id, &channel_id).await? {
        send_error(state, conn, refusal).await;
        return Ok(());
    }

    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let originals: Vec<Attachment> = sqlx::query_as("SELECT * FROM attachments WHERE message_id = ?")
        .bind(&source.id)
        .fetch_all(db)
        .await?;
    let upload_dir = &state.config.upload_dir;
    let files = copy_files(upload_dir, &id, &now, &originals).await;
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
        },
    };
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
    };
    if let Err(e) = store(db, &message, &files).await {
        tracing::error!("Forwarding {message_id} to {channel_id}: {e}");
        for file in &files {
            let _ = tokio::fs::remove_file(stored_path(upload_dir, &file.id, &file.filename)).await;
        }
        send_error(state, conn, "Failed to forward message").await;
        return Ok(());
    }

    let event = ServerEvent::Message {
        message,
        attachments: files,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

/// Why the user can't forward from `source` into `destination`, if they can't: both must be
/// channels they can read, the destination a text channel of the same server.
async fn refusal(
    db: &SqlitePool,
    user_id: &str,
    source: &str,
    destination: &str,
) -> sqlx::Result<Option<&'static str>> {
    if membership::can_access_channel(db, user_id, source).await? != Some(true) {
        return Ok(Some("Not a member of this server"));
    }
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
    let source_server: Option<String> =
        sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
            .bind(source)
            .fetch_optional(db)
            .await?;
    if source_server.as_deref() != Some(server_id.as_str()) {
        return Ok(Some("You can only forward to a channel in the same server"));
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
