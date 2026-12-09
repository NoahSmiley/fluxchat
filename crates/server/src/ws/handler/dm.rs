use std::sync::Arc;

use super::Connection;
use crate::models::DmMessage;
use crate::routes::dms::dm_participants;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// For an account that set up its DM keys, whether the connection's session is one of its
/// computers that the latest key backup version seals the backup key for: the apps say which
/// computer each session is on every start (`PUT /users/me/dm-devices/{id}`), a computer is in
/// the account once it wrote itself in, and a removed one is never sealed again. None while the
/// account has no backup. Only such a session sends DMs for a set-up account: not an old app
/// (0.6), whose messages nobody can open, nor a fresh sign-in on a removed computer, which still
/// holds the account's old key (docs/E2EE.md, "Sending").
async fn sealed_computer(state: &AppState, conn: &Connection) -> sqlx::Result<Option<bool>> {
    let latest: Option<String> = sqlx::query_scalar(
        "SELECT device_keys FROM dm_key_backups WHERE user_id = ? ORDER BY version DESC LIMIT 1",
    )
    .bind(&conn.user.id)
    .fetch_optional(&state.db)
    .await?;
    let Some(latest) = latest else {
        return Ok(None);
    };
    let device: Option<String> =
        sqlx::query_scalar(r#"SELECT dm_device_id FROM "session" WHERE token = ?"#)
            .bind(&conn.session)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    let sealed: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&latest).unwrap_or_default();
    Ok(Some(device.is_some_and(|d| sealed.contains_key(&d))))
}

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
        state.gateway.dm_subs.add(&dm_channel_id, conn.id).await;
    }
    Ok(())
}

/// Whether `id` is a message id as the apps choose one: a UUID, lowercase with hyphens.
fn valid_message_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.hyphenated().to_string() == id)
}

/// Stores an encrypted DM and delivers it to the connections that have the
/// conversation open. If none of the recipient's connections do, it is sent to
/// all of them instead. Once the sender's account set up its DM keys, only a session
/// that is one of its computers sealed in the latest version sends (`sealed_computer`);
/// anything else is dropped, and the connection is told (an `error` naming the message's id). It is stored under the id the app chose (its encryption
/// names it, so the apps can tell a copy under another id), or a new one for an app
/// from before; a malformed id, or one already used, stores nothing. A note to yourself (the DM
/// whose two people are the sender) has its own rules (`send_note`).
pub(super) async fn send_dm(
    state: &Arc<AppState>,
    conn: &Connection,
    dm_channel_id: String,
    ciphertext: String,
    mls_epoch: i64,
    id: Option<String>,
) -> sqlx::Result<()> {
    if id.as_deref().is_some_and(|id| !valid_message_id(id)) {
        return Ok(());
    }
    if sealed_computer(state, conn).await? == Some(false) {
        tracing::debug!("send_dm refused: the session isn't one of the account's sealed computers");
        // Answered, naming the message by the id the app chose: nothing goes without a word.
        let refused = ServerEvent::Error {
            message: "Not sent: your key backup on the server doesn't have this computer in it. Put your keys back on it first.".into(),
            nonce: id,
        };
        state.gateway.send_to(conn.id, &refused).await;
        return Ok(());
    }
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
    if recipient == *sender {
        return send_note(state, conn, dm_channel_id, ciphertext, mls_epoch, id).await;
    }

    let message = DmMessage {
        id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        dm_channel_id,
        sender_id: sender.clone(),
        ciphertext,
        mls_epoch,
        created_at: chrono::Utc::now().to_rfc3339(),
        from_old_app: false,
    };
    let stored = sqlx::query(
        "INSERT OR IGNORE INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at, from_old_app)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(&message.dm_channel_id)
    .bind(&message.sender_id)
    .bind(&message.ciphertext)
    .bind(message.mls_epoch)
    .bind(&message.created_at)
    .bind(message.from_old_app)
    .execute(&state.db)
    .await?;
    if stored.rows_affected() == 0 {
        return Ok(());
    }

    // Ids only: the phone fetches and decrypts it (crate::push).
    crate::push::Push::dm_message(state, &message, &recipient);
    let dm_channel_id = message.dm_channel_id.clone();
    let event = ServerEvent::DmMessage { message };
    state.gateway.broadcast_dm(&dm_channel_id, &event).await;
    if !state
        .gateway
        .is_user_subscribed_to_dm(&recipient, &dm_channel_id)
        .await
    {
        state.gateway.send_to_user(&recipient, &event).await;
    }
    Ok(())
}

/// What a note to yourself names in its v2 header (`v2:id:from:to:set up:body`, src/lib/crypto.ts):
/// its id and the two keys it is sealed with, if it is one.
fn note_header(ciphertext: &str) -> Option<(&str, &str, &str)> {
    let parts: Vec<&str> = ciphertext.split(':').collect();
    match parts.as_slice() {
        ["v2", id, from, to, "1", body] if !body.is_empty() => Some((id, from, to)),
        _ => None,
    }
}

/// A note to yourself: a DM whose two people are the sender (docs/E2EE.md, "Notes to yourself").
/// The apps seal it with the account's current key to that same key, so every computer of the
/// account reads it and nothing else does. The server takes one only as that: v2, under the id it
/// names, sealed from and to the key the latest key backup version names; nothing before the
/// account set up. So a computer that hasn't yet heard of a new account key (a rotation or a
/// removal elsewhere) doesn't store a note sealed with the old one, which the account's computers
/// hide as sealed with a replaced key once they know: it is refused, and told so, and sends again.
/// The check and the store are one transaction, dated inside it, after any version written
/// before it (routes::keys put_backup dates versions inside its own). Nobody is notified of their
/// own note, and only the connections that have it open hear of it.
async fn send_note(
    state: &Arc<AppState>,
    conn: &Connection,
    dm_channel_id: String,
    ciphertext: String,
    mls_epoch: i64,
    id: Option<String>,
) -> sqlx::Result<()> {
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let latest: Option<String> = sqlx::query_scalar(
        "SELECT public_key FROM dm_key_backups WHERE user_id = ? ORDER BY version DESC LIMIT 1",
    )
    .bind(&conn.user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let current = latest.as_deref().map(crate::routes::keys::key_id);
    let sealed_now = |(named, from, to): (&str, &str, &str)| {
        id.as_deref() == Some(named)
            && current
                .as_deref()
                .is_some_and(|c| !c.is_empty() && from == c && to == c)
    };
    let refusal = match &current {
        None => "Not sent: notes to yourself are sealed with your account's key, which isn't set up yet. Enter your password first.",
        Some(_) => "Not sent: your account's key changed just now. Send it again.",
    };
    let taken = note_header(&ciphertext).is_some_and(sealed_now);
    let (true, Some(id)) = (taken, id.clone()) else {
        drop(tx);
        let refused = ServerEvent::Error {
            message: refusal.into(),
            nonce: id,
        };
        state.gateway.send_to(conn.id, &refused).await;
        return Ok(());
    };
    let message = DmMessage {
        id,
        dm_channel_id,
        sender_id: conn.user.id.clone(),
        ciphertext,
        mls_epoch,
        created_at: chrono::Utc::now().to_rfc3339(),
        from_old_app: false,
    };
    let stored = sqlx::query(
        "INSERT OR IGNORE INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at, from_old_app)
         VALUES (?, ?, ?, ?, ?, ?, 0)",
    )
    .bind(&message.id)
    .bind(&message.dm_channel_id)
    .bind(&message.sender_id)
    .bind(&message.ciphertext)
    .bind(message.mls_epoch)
    .bind(&message.created_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if stored.rows_affected() == 0 {
        return Ok(());
    }
    let dm_channel_id = message.dm_channel_id.clone();
    let event = ServerEvent::DmMessage { message };
    state.gateway.broadcast_dm(&dm_channel_id, &event).await;
    Ok(())
}
