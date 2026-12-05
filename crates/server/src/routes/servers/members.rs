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
use crate::models::MemberWithUser;
use crate::profile_images;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// How long after promoting someone an admin may still demote them; after
/// that only the owner can.
const ADMIN_DEMOTION_WINDOW_HOURS: i64 = 72;

#[derive(Deserialize)]
pub struct UpdateMemberRoleRequest {
    role: String,
}

/// GET /api/servers/{serverId}/members
pub async fn list_members(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<MemberWithUser>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let members: Vec<MemberWithUser> = sqlx::query_as(
        r#"SELECT m.user_id, m.server_id, m.role, m.joined_at, u.username, u.image,
                  u.banner_css
           FROM memberships m
           JOIN "user" u ON u.id = m.user_id
           WHERE m.server_id = ?"#,
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    let public_url = &state.config.public_url;
    Ok(Json(
        members
            .into_iter()
            .map(|member| MemberWithUser {
                image: profile_images::public(public_url, member.image),
                banner_css: profile_images::public(public_url, member.banner_css),
                ..member
            })
            .collect(),
    ))
}

/// PATCH /api/members/{userId}/role
///
/// Roles are managed on the oldest server; the route predates multiple servers.
pub async fn update_member_role(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(target_user_id): Path<String>,
    Json(body): Json<UpdateMemberRoleRequest>,
) -> AppResult<StatusCode> {
    let server_id: String =
        sqlx::query_scalar("SELECT id FROM servers ORDER BY created_at ASC LIMIT 1")
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("No server found"))?;

    let caller_role = membership::role(&state.db, &user.id, &server_id).await?;
    if !caller_role.as_deref().is_some_and(membership::is_admin) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }

    let (target_role, role_updated_at) = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT role, role_updated_at FROM memberships WHERE user_id = ? AND server_id = ?",
    )
    .bind(&target_user_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Member not found"))?;

    if target_role == "owner" {
        return Err(AppError::forbidden("Cannot change owner role"));
    }
    if body.role != "admin" && body.role != "member" {
        return Err(AppError::bad_request("Role must be 'admin' or 'member'"));
    }

    let admin_demoting_admin =
        target_role == "admin" && body.role == "member" && caller_role.as_deref() == Some("admin");
    if admin_demoting_admin {
        let Some(promoted_at) = role_updated_at else {
            return Err(AppError::forbidden("Only the owner can demote this admin"));
        };
        if let Ok(promoted_at) = chrono::DateTime::parse_from_rfc3339(&promoted_at) {
            if (chrono::Utc::now() - promoted_at.to_utc()).num_hours() > ADMIN_DEMOTION_WINDOW_HOURS
            {
                return Err(AppError::forbidden(
                    "Admins can only demote other admins within 72 hours of their promotion. Only the owner can demote after that.",
                ));
            }
        }
    }

    sqlx::query(
        "UPDATE memberships SET role = ?, role_updated_at = ? WHERE user_id = ? AND server_id = ?",
    )
    .bind(&body.role)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(&target_user_id)
    .bind(&server_id)
    .execute(&state.db)
    .await?;

    state
        .gateway
        .broadcast_all(
            &ServerEvent::MemberRoleUpdated {
                server_id,
                user_id: target_user_id,
                role: body.role,
            },
            None,
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}
