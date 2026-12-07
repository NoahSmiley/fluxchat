use sqlx::{SqliteConnection, SqlitePool};
use std::sync::Arc;

use super::Connection;
use crate::audit;
use crate::embeds::urls::message_links;
use crate::membership;
use crate::models::{Attachment, Message};
use crate::routes::stickers;
use crate::validation::validate_message_content;
use crate::ws::events::ServerEvent;
use crate::AppState;

pub(super) async fn send_error(state: &AppState, conn: &Connection, message: impl Into<String>) {
    let event = ServerEvent::Error {
        message: message.into(),
    };
    state.gateway.send_to(conn.id, &event).await;
}

/// The sender and channel of a message, if it exists.
async fn message_origin(
    db: &SqlitePool,
    message_id: &str,
) -> sqlx::Result<Option<(String, String)>> {
    sqlx::query_as("SELECT sender_id, channel_id FROM messages WHERE id = ?")
        .bind(message_id)
        .fetch_optional(db)
        .await
}

/// Removes a message from the search index. FTS5 finds rows quickly only through MATCH or the
/// rowid, so `WHERE message_id = ?` alone reads every indexed message (about 50 ms at 500,000
/// messages, with the write lock held). Matching the id as a phrase in its own column finds the
/// row through the index, and the equality keeps exactly that row.
async fn unindex_message(conn: &mut SqliteConnection, message_id: &str) -> sqlx::Result<()> {
    let query = match id_phrase(message_id) {
        Some(phrase) => {
            sqlx::query("DELETE FROM messages_fts WHERE messages_fts MATCH ? AND message_id = ?")
                .bind(phrase)
        }
        None => sqlx::query("DELETE FROM messages_fts WHERE message_id = ?"),
    };
    query.bind(message_id).execute(conn).await?;
    Ok(())
}

/// An FTS5 query for `id` as a phrase in the message_id column, or `None` when the id has no
/// word characters for the index to hold.
fn id_phrase(id: &str) -> Option<String> {
    id.chars()
        .any(char::is_alphanumeric)
        .then(|| format!("message_id:\"{}\"", id.replace('"', "\"\"")))
}

// Stickers: a message that is one must be one of the channel's server's (routes::stickers).
async fn sticker_usable(
    state: &AppState,
    conn: &Connection,
    content: &str,
    channel_id: &str,
) -> sqlx::Result<bool> {
    let Some(sticker) = stickers::sticker_in(content) else {
        return Ok(true);
    };
    let usable = stickers::usable_in_channel(&state.db, sticker, channel_id).await?;
    if !usable {
        send_error(state, conn, "That sticker isn't in this server").await;
    }
    Ok(usable)
}

/// Subscribes to a channel's messages and typing, if the user belongs to its server.
pub(super) async fn join_channel(
    state: &AppState,
    conn: &Connection,
    channel_id: String,
) -> sqlx::Result<()> {
    let member = || membership::can_access_channel(&state.db, &conn.user.id, &channel_id);
    if member().await? != Some(true) {
        return Ok(());
    }
    state.gateway.channel_subs.add(&channel_id, conn.id).await;
    // Leaving or removal drops the user's subscriptions after their membership: one added
    // between that and the check above is caught here, so none outlasts the membership.
    if member().await? != Some(true) {
        state
            .gateway
            .channel_subs
            .remove(&channel_id, conn.id)
            .await;
    }
    Ok(())
}

pub(super) async fn send_message(
    state: &Arc<AppState>,
    conn: &Connection,
    channel_id: String,
    content: String,
    attachment_ids: Vec<String>,
) -> sqlx::Result<()> {
    if let Err(e) = validate_message_content(&content) {
        send_error(state, conn, e).await;
        return Ok(());
    }
    match membership::can_access_channel(&state.db, &conn.user.id, &channel_id).await? {
        Some(true) => {}
        Some(false) => {
            send_error(state, conn, "Not a member of this server").await;
            return Ok(());
        }
        None => {
            send_error(state, conn, "Channel not found").await;
            return Ok(());
        }
    }
    if !sticker_usable(state, conn, &content, &channel_id).await? {
        return Ok(());
    }

    let message = Message {
        id: uuid::Uuid::new_v4().to_string(),
        channel_id,
        sender_id: conn.user.id.clone(),
        content,
        created_at: chrono::Utc::now().to_rfc3339(),
        edited_at: None,
        embeds: None,
        suppress_embeds: false,
        pinned_at: None,
        pinned_by: None,
        forward: None,
        poll: None,
    };
    let (attachments, thread) = match store_message(&state.db, &message, &attachment_ids).await {
        Ok(stored) => stored,
        Err(e) => {
            tracing::error!("Saving message in {}: {e}", message.channel_id);
            send_error(state, conn, "Failed to save message").await;
            return Ok(());
        }
    };

    let (id, channel_id, content) = (
        message.id.clone(),
        message.channel_id.clone(),
        message.content.clone(),
    );
    if let Some(activity) = &thread {
        crate::threads::announce_message(state, activity).await;
    }
    state
        .gateway
        .broadcast_channel(
            &channel_id,
            &ServerEvent::Message {
                message: Box::new(message),
                attachments,
            },
            None,
        )
        .await;
    unfurl_in_background(state, id, channel_id, content);
    Ok(())
}

/// Unfurls a message's links after it has gone out, then stores its embeds and
/// sends them to the channel. Nothing is sent if the message was edited or its
/// embeds removed in the meantime.
fn unfurl_in_background(
    state: &Arc<AppState>,
    message_id: String,
    channel_id: String,
    content: String,
) {
    let links = message_links(&content);
    if links.is_empty() {
        return;
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let suppressed: Option<bool> =
            sqlx::query_scalar("SELECT suppress_embeds FROM messages WHERE id = ?")
                .bind(&message_id)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
        if suppressed != Some(false) {
            return;
        }
        let embeds = state.embeds.unfurl_all(&links).await;
        let Ok(json) = serde_json::to_string(&embeds) else {
            return;
        };
        let stored = sqlx::query(
            "UPDATE messages SET embeds = ? WHERE id = ? AND content = ? AND suppress_embeds = 0",
        )
        .bind(json)
        .bind(&message_id)
        .bind(&content)
        .execute(&state.db)
        .await;
        match stored {
            Ok(done) if done.rows_affected() == 1 => {}
            Ok(_) => return,
            Err(e) => {
                tracing::warn!("Storing embeds for {message_id}: {e}");
                return;
            }
        }
        let event = ServerEvent::MessageEmbeds {
            message_id,
            channel_id: channel_id.clone(),
            embeds,
            suppress_embeds: false,
        };
        state
            .gateway
            .broadcast_channel(&channel_id, &event, None)
            .await;
    });
}

/// Saves the message, indexes it for search and claims the sender's pending
/// uploads as its attachments, which are returned, with what it did to its thread if it is in one.
async fn store_message(
    db: &SqlitePool,
    message: &Message,
    attachment_ids: &[String],
) -> sqlx::Result<(Vec<Attachment>, Option<crate::threads::Activity>)> {
    let mut tx = db.begin().await?;
    sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&message.id)
        .bind(&message.channel_id)
        .bind(&message.sender_id)
        .bind(&message.content)
        .bind(&message.created_at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&message.id)
        .bind(&message.content)
        .execute(&mut *tx)
        .await?;

    let mut attachments = Vec::new();
    if !attachment_ids.is_empty() {
        for attachment_id in attachment_ids {
            sqlx::query(
                "UPDATE attachments SET message_id = ? WHERE id = ? AND uploader_id = ? AND message_id IS NULL",
            )
            .bind(&message.id)
            .bind(attachment_id)
            .bind(&message.sender_id)
            .execute(&mut *tx)
            .await?;
        }
        attachments = sqlx::query_as("SELECT * FROM attachments WHERE message_id = ?")
            .bind(&message.id)
            .fetch_all(&mut *tx)
            .await?;
    }
    let thread = crate::threads::record_message(&mut tx, message).await?;
    tx.commit().await?;
    Ok((attachments, thread))
}

pub(super) async fn edit_message(
    state: &Arc<AppState>,
    conn: &Connection,
    message_id: String,
    content: String,
) -> sqlx::Result<()> {
    if let Err(e) = validate_message_content(&content) {
        send_error(state, conn, e).await;
        return Ok(());
    }
    let Some((sender_id, channel_id)) = message_origin(&state.db, &message_id).await? else {
        return Ok(());
    };
    if sender_id != conn.user.id {
        send_error(state, conn, "Not your message").await;
        return Ok(());
    }
    // A forward shows the original as it was.
    if super::forward::is_forward(&state.db, &message_id).await? {
        send_error(state, conn, "A forwarded message can't be edited").await;
        return Ok(());
    }
    // Polls: the text is the question, which votes were cast on.
    if crate::polls::is_poll(&state.db, &message_id).await? {
        send_error(state, conn, "A poll can't be edited").await;
        return Ok(());
    }
    if !sticker_usable(state, conn, &content, &channel_id).await? {
        return Ok(());
    }

    let edited_at = chrono::Utc::now().to_rfc3339();
    let mut tx = state.db.begin().await?;
    // The old embeds were for the old text; new ones follow.
    sqlx::query("UPDATE messages SET content = ?, edited_at = ?, embeds = NULL WHERE id = ?")
        .bind(&content)
        .bind(&edited_at)
        .bind(&message_id)
        .execute(&mut *tx)
        .await?;
    unindex_message(&mut tx, &message_id).await?;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&message_id)
        .bind(&content)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let event = ServerEvent::MessageEdit {
        message_id: message_id.clone(),
        content: content.clone(),
        edited_at,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    unfurl_in_background(state, message_id, channel_id, content);
    Ok(())
}

/// The author removes a message's embeds, for everyone. They stay removed
/// through later edits.
pub(super) async fn suppress_embeds(
    state: &AppState,
    conn: &Connection,
    message_id: String,
) -> sqlx::Result<()> {
    let Some((sender_id, channel_id)) = message_origin(&state.db, &message_id).await? else {
        return Ok(());
    };
    if sender_id != conn.user.id {
        send_error(state, conn, "Not your message").await;
        return Ok(());
    }
    sqlx::query("UPDATE messages SET suppress_embeds = 1, embeds = '[]' WHERE id = ?")
        .bind(&message_id)
        .execute(&state.db)
        .await?;
    let event = ServerEvent::MessageEmbeds {
        message_id,
        channel_id: channel_id.clone(),
        embeds: Vec::new(),
        suppress_embeds: true,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

/// The author deletes their message; the owner and admins of its server delete anyone's.
pub(super) async fn delete_message(
    state: &AppState,
    conn: &Connection,
    message_id: String,
) -> sqlx::Result<()> {
    let Some((sender_id, channel_id)) = message_origin(&state.db, &message_id).await? else {
        return Ok(());
    };
    let by_author = sender_id == conn.user.id;
    if !by_author && !membership::is_channel_admin(&state.db, &conn.user.id, &channel_id).await? {
        send_error(state, conn, "Not your message").await;
        return Ok(());
    }

    let mut tx = state.db.begin().await?;
    unindex_message(&mut tx, &message_id).await?;
    let threads = crate::threads::record_delete(&mut tx, &message_id, &channel_id).await?;
    sqlx::query("DELETE FROM messages WHERE id = ?")
        .bind(&message_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if !by_author {
        let action = audit::Action::MessageDelete;
        let actor = &conn.user.id;
        audit::record_message(
            &state.db,
            actor,
            action,
            &message_id,
            &sender_id,
            &channel_id,
        )
        .await;
    }

    let event = ServerEvent::MessageDelete {
        message_id,
        channel_id: channel_id.clone(),
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    crate::threads::announce_changed(state, &threads).await;
    Ok(())
}

/// Typing shows only from members of the channel's server.
pub(super) async fn typing(
    state: &AppState,
    conn: &Connection,
    channel_id: String,
    active: bool,
) -> sqlx::Result<()> {
    if membership::can_access_channel(&state.db, &conn.user.id, &channel_id).await? != Some(true) {
        return Ok(());
    }
    let event = ServerEvent::Typing {
        channel_id: channel_id.clone(),
        user_id: conn.user.id.clone(),
        active,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, Some(conn.id))
        .await;
    Ok(())
}

pub(super) async fn add_reaction(
    state: &AppState,
    conn: &Connection,
    message_id: String,
    emoji: String,
) -> sqlx::Result<()> {
    let Some((_, channel_id)) = message_origin(&state.db, &message_id).await? else {
        return Ok(());
    };
    if membership::can_access_channel(&state.db, &conn.user.id, &channel_id).await? != Some(true) {
        send_error(state, conn, "Not a member of this server").await;
        return Ok(());
    }
    let added = sqlx::query(
        "INSERT INTO reactions (id, message_id, user_id, emoji, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5
         WHERE NOT EXISTS (SELECT 1 FROM reactions WHERE message_id = ?2 AND user_id = ?3 AND emoji = ?4)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&message_id)
    .bind(&conn.user.id)
    .bind(&emoji)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&state.db)
    .await?
    .rows_affected()
        > 0;
    if !added {
        return Ok(());
    }

    let event = ServerEvent::ReactionAdd {
        message_id,
        user_id: conn.user.id.clone(),
        emoji,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

pub(super) async fn remove_reaction(
    state: &AppState,
    conn: &Connection,
    message_id: String,
    emoji: String,
) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?")
        .bind(&message_id)
        .bind(&conn.user.id)
        .bind(&emoji)
        .execute(&state.db)
        .await?;
    let Some((_, channel_id)) = message_origin(&state.db, &message_id).await? else {
        return Ok(());
    };

    let event = ServerEvent::ReactionRemove {
        message_id,
        user_id: conn.user.id.clone(),
        emoji,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::id_phrase;

    #[test]
    fn id_phrase_quotes_the_id_for_its_column() {
        assert_eq!(
            id_phrase("6f1c2a3b-4e5d").as_deref(),
            Some(r#"message_id:"6f1c2a3b-4e5d""#)
        );
        assert_eq!(id_phrase(r#"a"b"#).as_deref(), Some(r#"message_id:"a""b""#));
        assert_eq!(id_phrase("--"), None);
    }
}
