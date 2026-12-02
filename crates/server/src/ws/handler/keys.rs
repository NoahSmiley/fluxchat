//! Relaying server group keys between members' clients. A member without the
//! key asks for it; any member that has it wraps it for them and shares it.
//! Both ends must belong to the server: anyone else could otherwise plant a
//! key they know in a member's client.

use std::collections::HashSet;

use super::Connection;
use crate::membership;
use crate::routes::keys::store_wrapped_key;
use crate::ws::events::ServerEvent;
use crate::AppState;

pub(super) async fn share_server_key(
    state: &AppState,
    conn: &Connection,
    server_id: String,
    target_user_id: String,
    encrypted_key: String,
) -> sqlx::Result<()> {
    let db = &state.db;
    if membership::role(db, &conn.user.id, &server_id)
        .await?
        .is_none()
        || membership::role(db, &target_user_id, &server_id)
            .await?
            .is_none()
    {
        return Ok(());
    }

    // Delivered even if storing fails: the recipient is waiting for it now.
    let stored = store_wrapped_key(
        db,
        &server_id,
        &target_user_id,
        &encrypted_key,
        &conn.user.id,
    )
    .await;
    if let Err(e) = stored {
        tracing::error!("Storing server key for {target_user_id}: {e}");
    }

    let event = ServerEvent::ServerKeyShared {
        server_id,
        encrypted_key,
        sender_id: conn.user.id.clone(),
    };
    state.gateway.send_to_user(&target_user_id, &event).await;
    Ok(())
}

/// Asks the server's other members (including the requester's other devices)
/// for the key.
pub(super) async fn request_server_key(
    state: &AppState,
    conn: &Connection,
    server_id: String,
) -> sqlx::Result<()> {
    let members: HashSet<String> =
        sqlx::query_scalar("SELECT user_id FROM memberships WHERE server_id = ?")
            .bind(&server_id)
            .fetch_all(&state.db)
            .await?
            .into_iter()
            .collect();
    if !members.contains(&conn.user.id) {
        return Ok(());
    }

    let event = ServerEvent::ServerKeyRequested {
        server_id,
        user_id: conn.user.id.clone(),
    };
    state
        .gateway
        .send_to_users(&members, &event, Some(conn.id))
        .await;
    Ok(())
}
