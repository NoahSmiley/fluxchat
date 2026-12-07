//! Polls over the gateway (crate::polls, which keeps who sees what): posting one, voting, and
//! ending one early.

use std::sync::Arc;

use super::Connection;
use crate::membership;
use crate::polls::{self, NewPoll};
use crate::routes::auth::is_test_deployment;
use crate::ws::events::ServerEvent;
use crate::AppState;

async fn send_error(state: &AppState, conn: &Connection, message: &str) {
    let event = ServerEvent::Error {
        message: message.to_string(),
    };
    state.gateway.send_to(conn.id, &event).await;
}

/// `send_message` with a poll: checked as a message is, stored with its poll, sent to the channel
/// as the usual `message` event (the poll without results), and timed to end. Its links aren't
/// unfurled: the card shows the question.
pub(super) async fn send_poll(
    state: &Arc<AppState>,
    conn: &Connection,
    channel_id: String,
    poll: NewPoll,
    attachment_ids: Vec<String>,
) -> sqlx::Result<()> {
    let poll = match poll.validate(is_test_deployment(&state.config.auth_secret)) {
        Ok(poll) => poll,
        Err(refused) => {
            send_error(state, conn, refused).await;
            return Ok(());
        }
    };
    if !attachment_ids.is_empty() {
        send_error(state, conn, "A poll can't carry files").await;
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

    let id = uuid::Uuid::new_v4().to_string();
    let message = match polls::create(&state.db, id, channel_id, conn.user.id.clone(), poll).await {
        Ok(message) => message,
        Err(e) => {
            tracing::error!("Saving a poll: {e}");
            send_error(state, conn, "Failed to save message").await;
            return Ok(());
        }
    };
    let (id, channel_id) = (message.id.clone(), message.channel_id.clone());
    let ends_at = message
        .poll
        .as_ref()
        .map(|p| p.ends_at.clone())
        .unwrap_or_default();
    let event = ServerEvent::Message {
        message: Box::new(message),
        attachments: Vec::new(),
    };
    state
        .gateway
        .broadcast_channel(&channel_id, &event, None)
        .await;
    polls::schedule(state, id, ends_at);
    Ok(())
}

pub(super) async fn vote(
    state: &AppState,
    conn: &Connection,
    message_id: String,
    answers: Vec<usize>,
) -> sqlx::Result<()> {
    if let Err(refused) = polls::vote(state, &conn.user.id, &message_id, answers).await? {
        send_error(state, conn, refused).await;
    }
    Ok(())
}

pub(super) async fn end(
    state: &AppState,
    conn: &Connection,
    message_id: String,
) -> sqlx::Result<()> {
    if let Err(refused) = polls::end_early(state, &conn.user.id, &message_id).await? {
        send_error(state, conn, refused).await;
    }
    Ok(())
}
