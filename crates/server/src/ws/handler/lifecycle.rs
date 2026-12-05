use axum::extract::ws::Utf8Bytes;
use tokio::sync::mpsc;

use super::{voice, Connection};
use crate::ws::events::ServerEvent;
use crate::AppState;

/// Registers the connection, announces the user as online (unless invisible),
/// and sends the new client the current voice, presence and activity state.
pub(super) async fn connect(
    state: &AppState,
    conn: &Connection,
    tx: mpsc::UnboundedSender<Utf8Bytes>,
) {
    let user = &conn.user;
    let stored: sqlx::Result<Option<String>> =
        sqlx::query_scalar(r#"SELECT status FROM "user" WHERE id = ?"#)
            .bind(&user.id)
            .fetch_optional(&state.db)
            .await;
    let status = stored
        .inspect_err(|e| tracing::error!("Loading status of {}: {e}", user.id))
        .ok()
        .flatten()
        .unwrap_or_else(|| "online".to_string());

    let gateway = &state.gateway;
    gateway
        .register(
            conn.id,
            user.id.clone(),
            user.username.clone(),
            tx,
            status.clone(),
        )
        .await;

    if status != "invisible" {
        let presence = ServerEvent::Presence {
            user_id: user.id.clone(),
            status: status.clone(),
        };
        gateway.broadcast_all(&presence, None).await;
    }

    for (channel_id, participants) in gateway.voice_states().await {
        gateway
            .send_to(
                conn.id,
                &ServerEvent::VoiceState {
                    channel_id,
                    participants,
                },
            )
            .await;
    }
    for (user_id, status) in gateway.online_user_statuses().await {
        if user_id != user.id {
            gateway
                .send_to(conn.id, &ServerEvent::Presence { user_id, status })
                .await;
        }
    }
    // Invisible users still see their own status.
    let own = ServerEvent::Presence {
        user_id: user.id.clone(),
        status,
    };
    gateway.send_to(conn.id, &own).await;
    for (user_id, activity) in gateway.activities().await {
        let event = ServerEvent::ActivityUpdate {
            user_id,
            activity: Some(activity),
        };
        gateway.send_to(conn.id, &event).await;
    }
}

/// Removes the connection, taking it out of voice. The user's activity is
/// cleared and they go offline only if this was their last connection.
pub(super) async fn disconnect(state: &AppState, conn: &Connection) {
    let gateway = &state.gateway;
    let left = gateway.voice_leave(conn.id).await;
    let client = gateway.unregister(conn.id).await;
    if let Some(left) = left {
        voice::announce_leave(state, &conn.user, left).await;
    }

    let user_id = &conn.user.id;
    let cleared = ServerEvent::ActivityUpdate {
        user_id: user_id.clone(),
        activity: None,
    };
    if gateway.broadcast_unless_connected(user_id, &cleared).await {
        // An invisible user already shows as offline.
        if client.as_ref().is_none_or(|c| c.status != "invisible") {
            let offline = ServerEvent::Presence {
                user_id: user_id.clone(),
                status: "offline".into(),
            };
            gateway.broadcast_unless_connected(user_id, &offline).await;
        }
    } else if client.as_ref().is_some_and(|c| c.activity.is_some()) {
        // Still here on another device or window, so still online: what shows is that
        // connection's activity, if it has one, rather than this one's.
        let activity = ServerEvent::ActivityUpdate {
            user_id: user_id.clone(),
            activity: gateway.activity_of(user_id).await,
        };
        gateway.broadcast_all(&activity, None).await;
    }
}
