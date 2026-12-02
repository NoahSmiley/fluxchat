mod channels;
mod members;
mod rooms;

pub use channels::{
    create_channel, delete_channel, list_channels, reorder_channels, update_channel,
};
pub use members::{list_members, update_member_role};
pub use rooms::{accept_knock, invite_to_room, move_user};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::{Server, ServerWithRole};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
pub struct UpdateServerRequest {
    name: Option<String>,
}

/// GET /api/servers
pub async fn list_servers(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<ServerWithRole>>> {
    let servers = sqlx::query_as(
        "SELECT s.id, s.name, s.owner_id, s.invite_code, s.created_at, m.role
         FROM memberships m
         JOIN servers s ON s.id = m.server_id
         WHERE m.user_id = ?",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(servers))
}

/// GET /api/servers/{serverId}
pub async fn get_server(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<ServerWithRole>> {
    sqlx::query_as(
        "SELECT s.id, s.name, s.owner_id, s.invite_code, s.created_at, m.role
         FROM memberships m
         JOIN servers s ON s.id = m.server_id
         WHERE m.user_id = ? AND s.id = ?",
    )
    .bind(&user.id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .map(Json)
    .ok_or_else(|| AppError::forbidden("Not a member of this server"))
}

/// PATCH /api/servers/{serverId}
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

    if let Some(name) = body.name {
        flux_shared::validation::validate_server_name(&name).map_err(AppError::bad_request)?;
        server.name = name.trim().to_string();
        sqlx::query("UPDATE servers SET name = ? WHERE id = ?")
            .bind(&server.name)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
    }

    state
        .gateway
        .broadcast_all(
            &ServerEvent::ServerUpdated {
                server_id,
                name: server.name.clone(),
            },
            None,
        )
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

    sqlx::query("DELETE FROM memberships WHERE user_id = ? AND server_id = ?")
        .bind(&user.id)
        .bind(&server_id)
        .execute(&state.db)
        .await?;

    state
        .gateway
        .broadcast_all(
            &ServerEvent::MemberLeft {
                server_id,
                user_id: user.id,
            },
            None,
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}
