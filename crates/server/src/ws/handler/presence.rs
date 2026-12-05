use super::Connection;
use crate::ws::events::{ActivityInfo, ServerEvent};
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
    state.gateway.broadcast_all(&event, None).await;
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
    state.gateway.broadcast_all(&event, None).await;
    // The user's own windows and devices see the real status, invisible included.
    let own = ServerEvent::Presence {
        user_id: conn.user.id.clone(),
        status,
    };
    state.gateway.send_to_user(&conn.user.id, &own).await;
}
