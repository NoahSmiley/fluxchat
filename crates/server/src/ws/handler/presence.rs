use std::sync::Arc;

use super::{voice, Connection};
use crate::ws::events::{ActivityInfo, ServerEvent};
use crate::ws::gateway::Outbox;
use crate::AppState;

const STATUSES: &[&str] = &["online", "idle", "dnd", "invisible"];

pub(super) async fn update_activity(
    state: &AppState,
    conn: &Connection,
    activity: Option<ActivityInfo>,
) {
    state.gateway.set_activity(conn.id, activity.clone()).await;
    let event = ServerEvent::ActivityUpdate {
        user_id: conn.user.id.clone(),
        activity,
    };
    state.gateway.broadcast_all(&event).await;
}

/// Changes the user's status, on all of their connections, and remembers it for their next one.
pub(super) async fn update_status(state: &AppState, conn: &Connection, status: String) {
    if !STATUSES.contains(&status.as_str()) {
        return;
    }
    state.gateway.set_status(&conn.user.id, &status).await;
    let saved = sqlx::query(r#"UPDATE "user" SET status = ? WHERE id = ?"#)
        .bind(&status)
        .bind(&conn.user.id)
        .execute(&state.db)
        .await;
    if let Err(e) = saved {
        tracing::error!("Saving status of {}: {e}", conn.user.id);
    }

    let public_status = if status == "invisible" {
        "offline"
    } else {
        &status
    };
    let event = ServerEvent::Presence {
        user_id: conn.user.id.clone(),
        status: public_status.to_string(),
    };
    state.gateway.broadcast_all(&event).await;
    // The user's own windows and devices see the real status, invisible included.
    let own = ServerEvent::Presence {
        user_id: conn.user.id.clone(),
        status,
    };
    state.gateway.send_to_user(&conn.user.id, &own).await;
}

/// Registers the connection, announces the user as online (unless invisible),
/// and sends the new client the current voice, presence and activity state.
pub(super) async fn connect(state: &AppState, conn: &Connection, outbox: Outbox) {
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
            outbox,
            status.clone(),
        )
        .await;

    if status != "invisible" {
        let presence = ServerEvent::Presence {
            user_id: user.id.clone(),
            status: status.clone(),
        };
        gateway.broadcast_all(&presence).await;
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

/// Removes the connection. A connection in a call that dropped keeps its seat for the grace
/// period (voice::hold_after_drop); one whose session was signed out (`revoked`) leaves at once.
/// The user's activity is cleared and they go offline only if this was their last connection.
pub(super) async fn disconnect(state: &Arc<AppState>, conn: &Connection, revoked: bool) {
    let gateway = &state.gateway;
    let held = if revoked {
        None
    } else {
        gateway.hold_voice(conn.id).await
    };
    let left = gateway.voice_leave(conn.id).await;
    let client = gateway.unregister(conn.id).await;
    if let Some(left) = left {
        voice::announce_leave(state, &conn.user, left).await;
    }
    if let Some(channel_id) = held {
        voice::hold_after_drop(state, conn, channel_id);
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
        gateway.broadcast_all(&activity).await;
    }
}
