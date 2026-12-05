use super::Connection;
use crate::models::DmMessage;
use crate::routes::dms::dm_participants;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// Subscribes to a conversation's messages, if the user is one of its two people.
pub(super) async fn join_dm(
    state: &AppState,
    conn: &Connection,
    dm_channel_id: String,
) -> sqlx::Result<()> {
    let Some((user1, user2)) = dm_participants(&state.db, &dm_channel_id).await? else {
        return Ok(());
    };
    if conn.user.id == user1 || conn.user.id == user2 {
        state.gateway.subscribe_dm(conn.id, &dm_channel_id).await;
    }
    Ok(())
}

/// Stores an encrypted DM and delivers it to the connections that have the
/// conversation open. If none of the recipient's connections do, it is sent to
/// all of them instead.
pub(super) async fn send_dm(
    state: &AppState,
    conn: &Connection,
    dm_channel_id: String,
    ciphertext: String,
    mls_epoch: i64,
) -> sqlx::Result<()> {
    let Some((user1, user2)) = dm_participants(&state.db, &dm_channel_id).await? else {
        return Ok(());
    };
    let sender = &conn.user.id;
    let recipient = if *sender == user1 {
        user2
    } else if *sender == user2 {
        user1
    } else {
        return Ok(());
    };

    let message = DmMessage {
        id: uuid::Uuid::new_v4().to_string(),
        dm_channel_id,
        sender_id: sender.clone(),
        ciphertext,
        mls_epoch,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(&message.dm_channel_id)
    .bind(&message.sender_id)
    .bind(&message.ciphertext)
    .bind(message.mls_epoch)
    .bind(&message.created_at)
    .execute(&state.db)
    .await?;

    let dm_channel_id = message.dm_channel_id.clone();
    let event = ServerEvent::DmMessage { message };
    state.gateway.broadcast_dm(&dm_channel_id, &event).await;
    if recipient != *sender
        && !state
            .gateway
            .is_user_subscribed_to_dm(&recipient, &dm_channel_id)
            .await
    {
        state.gateway.send_to_user(&recipient, &event).await;
    }
    Ok(())
}
