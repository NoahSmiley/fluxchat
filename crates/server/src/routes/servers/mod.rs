mod channels;
mod members;
mod rooms;

pub use channels::{
    create_channel, delete_channel, list_channels, reorder_channels, update_channel,
};
pub use members::{
    list_members, remove_member, set_nickname, set_voice_moderation, update_member_role,
};
pub use rooms::{accept_knock, invite_to_room, move_user};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::{Server, ServerWithRole};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateServerRequest {
    name: Option<String>,
    /// Clean up old threads automatically (crate::threads::clean_up).
    thread_cleanup: Option<bool>,
}

/// GET /api/servers
pub async fn list_servers(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<ServerWithRole>>> {
    let servers = sqlx::query_as(
        "SELECT s.id, s.name, s.owner_id, s.created_at, s.thread_cleanup, m.role
         FROM memberships m
         JOIN servers s ON s.id = m.server_id
         WHERE m.user_id = ?",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(servers))
}

/// PATCH /api/servers/{serverId}
///
/// Admins rename the server and turn cleaning up old threads on or off; each change is recorded.
pub async fn update_server(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<UpdateServerRequest>,
) -> AppResult<Json<Server>> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;

    let mut server = sqlx::query_as::<_, Server>("SELECT * FROM servers WHERE id = ?")
        .bind(&server_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("Server not found"))?;
    let old_name = server.name.clone();
    let mut changes = audit::Changes::new();

    if let Some(name) = body.name {
        crate::validation::validate_server_name(&name).map_err(AppError::bad_request)?;
        server.name = name.trim().to_string();
        sqlx::query("UPDATE servers SET name = ? WHERE id = ?")
            .bind(&server.name)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        audit::change(&mut changes, "name", &*old_name, &*server.name);
    }
    if let Some(on) = body.thread_cleanup {
        sqlx::query("UPDATE servers SET thread_cleanup = ? WHERE id = ?")
            .bind(on)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        audit::change(&mut changes, "threadCleanup", server.thread_cleanup, on);
        server.thread_cleanup = on;
    }
    if !changes.is_empty() {
        let target = Target::new("server", &server_id, &old_name);
        let action = Action::ServerUpdate;
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            action,
            target,
            Some(changes.into()),
        )
        .await;
    }

    state
        .gateway
        .broadcast_all(&ServerEvent::ServerUpdated {
            server_id,
            name: server.name.clone(),
            thread_cleanup: server.thread_cleanup,
        })
        .await;
    Ok(Json(server))
}

/// DELETE /api/servers/{serverId}/members/me
pub async fn leave_server(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<StatusCode> {
    let role = membership::require_member(&state.db, &user.id, &server_id).await?;
    if role == "owner" {
        return Err(AppError::bad_request(
            "Server owner cannot leave. Delete the server instead.",
        ));
    }

    members::depart(&state, &server_id, &user.id).await?;
    Ok(StatusCode::NO_CONTENT)
}
