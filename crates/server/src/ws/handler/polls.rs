//! Polls over the gateway (crate::polls, which keeps who sees what): voting, and ending one early.
//! Posting one is `send_message` with a poll, through the one send path (crate::sending).

use super::Connection;
use crate::polls;
use crate::ws::events::ServerEvent;
use crate::AppState;

async fn send_error(state: &AppState, conn: &Connection, message: &str) {
    state
        .gateway
        .send_to(conn.id, &ServerEvent::error(message))
        .await;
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
