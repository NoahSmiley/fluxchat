//! Relaying server group keys between members' clients. A member without the
//! key asks for it; any member that has it wraps it for them and shares it.

use super::Connection;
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
    // Delivered even if storing fails: the recipient is waiting for it now.
    let stored = store_wrapped_key(&state.db, &server_id, &target_user_id, &encrypted_key, &conn.user.id).await;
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

pub(super) async fn request_server_key(state: &AppState, conn: &Connection, server_id: String) -> sqlx::Result<()> {
    let event = ServerEvent::ServerKeyRequested {
        server_id,
        user_id: conn.user.id.clone(),
    };
    state.gateway.broadcast_all(&event, Some(conn.id)).await;
    Ok(())
}
