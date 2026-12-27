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
use crate::voice_servers;
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateServerRequest {
    name: Option<String>,
    /// Clean up old threads automatically (crate::threads::clean_up).
    thread_cleanup: Option<bool>,
    /// The voice server calls go on by default (crate::voice_servers), by id; null: the first.
    #[serde(default, deserialize_with = "crate::routes::users::present")]
    voice_server: Option<serde_json::Value>,
    /// The server rooms' music comes from by default (crate::music::remote), by id; null: this one.
    #[serde(default, deserialize_with = "crate::routes::users::present")]
    music_server: Option<serde_json::Value>,
    /// The server that sends the uploads people open (routes::files::servers), by id; null: this one.
    #[serde(default, deserialize_with = "crate::routes::users::present")]
    file_server: Option<serde_json::Value>,
}

/// GET /api/servers
pub async fn list_servers(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<ServerWithRole>>> {
    let servers = sqlx::query_as(
        "SELECT s.id, s.name, s.owner_id, s.created_at, s.thread_cleanup, s.voice_server, s.music_server, s.file_server, m.role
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
/// Admins rename the server, turn cleaning up old threads on or off, and choose the voice server
/// calls go on by default, the one music comes from and the one uploads are sent by; each change is
/// recorded. A call going on stays where it is, and so do tracks already queued.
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
    if let Some(choice) = crate::routes::users::nullable_text(&body.voice_server) {
        let servers = &state.voice_servers;
        let choice = voice_servers::chosen(servers, choice)?;
        sqlx::query("UPDATE servers SET voice_server = ? WHERE id = ?")
            .bind(&choice)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        audit::change(
            &mut changes,
            "voiceServer",
            voice_servers::name_of(servers, server.voice_server.as_deref()),
            voice_servers::name_of(servers, choice.as_deref()),
        );
        server.voice_server = choice;
    }
    let mut new_music = false;
    if let Some(choice) = crate::routes::users::nullable_text(&body.music_server) {
        let choice = crate::routes::music::chosen_server(&state, choice)?;
        sqlx::query("UPDATE servers SET music_server = ? WHERE id = ?")
            .bind(&choice)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        audit::change(
            &mut changes,
            "musicServer",
            crate::routes::music::server_name(&state, server.music_server.as_deref()),
            crate::routes::music::server_name(&state, choice.as_deref()),
        );
        new_music = choice != server.music_server;
        server.music_server = choice;
    }
    if let Some(choice) = crate::routes::users::nullable_text(&body.file_server) {
        let choice = crate::routes::music::chosen_server(&state, choice)?;
        sqlx::query("UPDATE servers SET file_server = ? WHERE id = ?")
            .bind(&choice)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        audit::change(
            &mut changes,
            "fileServer",
            crate::routes::music::server_name(&state, server.file_server.as_deref()),
            crate::routes::music::server_name(&state, choice.as_deref()),
        );
        server.file_server = choice;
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

    if new_music {
        let rooms: Vec<String> =
            sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ? AND type = 'voice' AND music_server IS NULL")
                .bind(&server_id)
                .fetch_all(&state.db)
                .await?;
        crate::music::remote::choice_changed(&state, &rooms).await;
    }
    state
        .gateway
        .broadcast_all(&ServerEvent::ServerUpdated {
            server_id,
            name: server.name.clone(),
            thread_cleanup: server.thread_cleanup,
            voice_server: server.voice_server.clone(),
            music_server: server.music_server.clone(),
            file_server: server.file_server.clone(),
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
