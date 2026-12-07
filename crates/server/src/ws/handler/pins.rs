//! Pinned messages: the server's owner and admins pin and unpin a channel's messages, up to
//! `MAX_PINS` per channel, and everyone in the channel hears of it. The pins themselves are
//! listed over REST (routes::messages::pins).

use super::chat::send_error;
use super::Connection;
use crate::audit;
use crate::membership;
use crate::models::MAX_PINS;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// Pins (`pin`) or unpins a message, if the caller is an admin of its channel's server. Pinning
/// a pinned message, or unpinning one that isn't, changes nothing and tells no one.
pub(super) async fn set_pinned(
    state: &AppState,
    conn: &Connection,
    message_id: String,
    pin: bool,
) -> sqlx::Result<()> {
    let target: Option<(String, String, String)> = sqlx::query_as(
        "SELECT m.channel_id, c.server_id, m.sender_id FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE m.id = ?",
    )
    .bind(&message_id)
    .fetch_optional(&state.db)
    .await?;
    let Some((channel_id, server_id, author_id)) = target else {
        send_error(state, conn, "Message not found").await;
        return Ok(());
    };
    match membership::role(&state.db, &conn.user.id, &server_id).await? {
        Some(role) if membership::is_admin(&role) => {}
        Some(_) => {
            send_error(state, conn, "Only admins can pin messages").await;
            return Ok(());
        }
        None => {
            send_error(state, conn, "Not a member of this server").await;
            return Ok(());
        }
    }

    let pinned_at = pin.then(|| chrono::Utc::now().to_rfc3339());
    let pinned_by = pin.then(|| conn.user.id.clone());
    let changed = if pin {
        // One statement, so two admins pinning at once can't take a channel past the limit.
        sqlx::query(
            "UPDATE messages SET pinned_at = ?1, pinned_by = ?2
             WHERE id = ?3 AND pinned_at IS NULL
               AND (SELECT COUNT(*) FROM messages WHERE channel_id = ?4 AND pinned_at IS NOT NULL) < ?5",
        )
        .bind(&pinned_at)
        .bind(&pinned_by)
        .bind(&message_id)
        .bind(&channel_id)
        .bind(MAX_PINS)
        .execute(&state.db)
        .await?
        .rows_affected()
            > 0
    } else {
        sqlx::query(
            "UPDATE messages SET pinned_at = NULL, pinned_by = NULL WHERE id = ? AND pinned_at IS NOT NULL",
        )
        .bind(&message_id)
        .execute(&state.db)
        .await?
        .rows_affected()
            > 0
    };
    if !changed {
        // It already was as asked; or, pinning, the channel is at the limit (or the message has
        // just been deleted, which its channel hears of anyway).
        if pin && is_pinned(state, &message_id).await? == Some(false) {
            send_error(
                state,
                conn,
                format!("A channel can have {MAX_PINS} pinned messages. Unpin one to pin this."),
            )
            .await;
        }
        return Ok(());
    }
    let action = if pin {
        audit::Action::MessagePin
    } else {
        audit::Action::MessageUnpin
    };
    let actor = &conn.user.id;
    audit::record_message(
        &state.db,
        actor,
        action,
        &message_id,
        &author_id,
        &channel_id,
    )
    .await;

    let event = ServerEvent::MessagePin {
        message_id,
        channel_id: channel_id.clone(),
        pinned_at,
        pinned_by,
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    Ok(())
}

/// Whether the message is pinned; `None` if it doesn't exist.
async fn is_pinned(state: &AppState, message_id: &str) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar("SELECT pinned_at IS NOT NULL FROM messages WHERE id = ?")
        .bind(message_id)
        .fetch_optional(&state.db)
        .await
}
