use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

use crate::audit::{self, Action, Target};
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

/// `nickname`: the new one, or `null` (or an empty string) to clear it.
#[derive(Deserialize)]
pub struct NicknameRequest {
    nickname: Option<String>,
}

#[derive(Deserialize)]
pub struct VoiceModerationRequest {
    muted: bool,
    deafened: bool,
}

/// PUT /api/servers/{serverId}/members/{userId}/voice
///
/// Server mute and deafen (crate::voice_moderation), with removal's rules: admins moderate
/// members, only the owner moderates an admin, and nobody the owner. Kept until lifted; in a call
/// it applies at once (LiveKit takes the microphone down, or stops what they hear), and everyone
/// sees it in the call's occupants. Saved even when LiveKit can't be told (502): their next
/// join holds them to it.
pub async fn set_voice_moderation(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, target_user_id)): Path<(String, String)>,
    Json(body): Json<VoiceModerationRequest>,
) -> AppResult<StatusCode> {
    use crate::voice_moderation::{self, Moderation};

    let caller_role = membership::role(&state.db, &user.id, &server_id).await?;
    if !caller_role.as_deref().is_some_and(membership::is_admin) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }
    let (target_role, target_name) = sqlx::query_as::<_, (String, String)>(
        r#"SELECT m.role, u.username FROM memberships m JOIN "user" u ON u.id = m.user_id
           WHERE m.user_id = ? AND m.server_id = ?"#,
    )
    .bind(&target_user_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Member not found"))?;
    match target_role.as_str() {
        "owner" => return Err(AppError::forbidden("The owner can't be muted or deafened")),
        "admin" if caller_role.as_deref() != Some("owner") => {
            return Err(AppError::forbidden("Only the owner can mute or deafen an admin"));
        }
        _ => {}
    }

    let before = voice_moderation::of(&state.db, &target_user_id, &server_id).await?;
    let after = Moderation {
        muted: body.muted,
        deafened: body.deafened,
    };
    if before == after {
        return Ok(StatusCode::NO_CONTENT);
    }
    sqlx::query(
        "UPDATE memberships SET voice_muted = ?, voice_deafened = ? WHERE user_id = ? AND server_id = ?",
    )
    .bind(after.muted)
    .bind(after.deafened)
    .bind(&target_user_id)
    .bind(&server_id)
    .execute(&state.db)
    .await?;
    let mut changed = serde_json::Map::new();
    if before.muted != after.muted {
        changed.insert("muted".into(), json!({ "from": before.muted, "to": after.muted }));
    }
    if before.deafened != after.deafened {
        changed.insert("deafened".into(), json!({ "from": before.deafened, "to": after.deafened }));
    }
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::MemberVoice,
        Target::new("member", &target_user_id, &target_name),
        Some(serde_json::Value::Object(changed)),
    )
    .await;

    // The calls of this server they are in: everyone sees it, and LiveKit holds them to it.
    let channels: Vec<String> =
        sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ? AND type = 'voice'")
            .bind(&server_id)
            .fetch_all(&state.db)
            .await?;
    let mut failed = None;
    for channel_id in channels {
        if !state
            .gateway
            .set_voice_moderation(&channel_id, &target_user_id, after)
            .await
        {
            continue;
        }
        let participants = state.gateway.voice_channel_participants(&channel_id).await;
        state
            .gateway
            .broadcast_all(&ServerEvent::VoiceState {
                channel_id: channel_id.clone(),
                participants,
            })
            .await;
        if let Err(e) =
            voice_moderation::tell_livekit(&state.voice_servers, &channel_id, &target_user_id, after).await
        {
            tracing::error!("Telling LiveKit of {target_user_id}'s server mute in {channel_id}: {e}");
            failed = Some(e);
        }
    }
    match failed {
        None => Ok(StatusCode::NO_CONTENT),
        Some(e) => Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            format!("Saved, but the call couldn't be told: {e}"),
        )),
    }
}

/// PUT /api/servers/{serverId}/members/{userId}/nickname
///
/// What the server calls someone instead of their username, as Discord's nicknames: everyone sets
/// their own, and admins set or clear other people's with removal's rules (admins those of
/// members, only the owner an admin's, nobody the owner's). 1 to 32 characters, trimmed; empty or
/// `null` clears it. Everyone hears `member_nickname_updated`, and an admin's change to someone
/// else's is recorded. The answer is the nickname as kept.
pub async fn set_nickname(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, target_user_id)): Path<(String, String)>,
    Json(body): Json<NicknameRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let caller_role = membership::require_member(&state.db, &user.id, &server_id).await?;
    let (target_role, target_name, before) = sqlx::query_as::<_, (String, String, Option<String>)>(
        r#"SELECT m.role, u.username, m.nickname FROM memberships m JOIN "user" u ON u.id = m.user_id
           WHERE m.user_id = ? AND m.server_id = ?"#,
    )
    .bind(&target_user_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Member not found"))?;
    let own = target_user_id == user.id;
    if !own {
        if !membership::is_admin(&caller_role) {
            return Err(AppError::forbidden("Insufficient permissions"));
        }
        match target_role.as_str() {
            "owner" => return Err(AppError::forbidden("Only the owner can change their nickname")),
            "admin" if caller_role != "owner" => {
                return Err(AppError::forbidden("Only the owner can change an admin's nickname"));
            }
            _ => {}
        }
    }

    let after = crate::validation::validate_nickname(body.nickname.as_deref().unwrap_or(""))
        .map_err(AppError::bad_request)?;
    if before != after {
        sqlx::query("UPDATE memberships SET nickname = ? WHERE user_id = ? AND server_id = ?")
            .bind(&after)
            .bind(&target_user_id)
            .bind(&server_id)
            .execute(&state.db)
            .await?;
        if !own {
            audit::record(
                &state.db,
                &server_id,
                &user.id,
                Action::MemberNickname,
                Target::new("member", &target_user_id, &target_name),
                Some(json!({ "from": before, "to": after })),
            )
            .await;
        }
        state
            .gateway
            .broadcast_all(&ServerEvent::MemberNicknameUpdated {
                server_id,
                user_id: target_user_id,
                nickname: after.clone(),
            })
            .await;
    }
    Ok(Json(json!({ "nickname": after })))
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
                  u.banner_css, m.nickname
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

/// DELETE /api/servers/{serverId}/members/{userId}
///
/// The owner removes anyone but themselves; admins remove members, not other admins or the owner.
pub async fn remove_member(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, target_user_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    let caller_role = membership::role(&state.db, &user.id, &server_id).await?;
    if !caller_role.as_deref().is_some_and(membership::is_admin) {
        return Err(AppError::forbidden("Insufficient permissions"));
    }
    if target_user_id == user.id {
        return Err(AppError::bad_request("You can't remove yourself"));
    }
    let (target_role, target_name) = sqlx::query_as::<_, (String, String)>(
        r#"SELECT m.role, u.username FROM memberships m JOIN "user" u ON u.id = m.user_id
           WHERE m.user_id = ? AND m.server_id = ?"#,
    )
    .bind(&target_user_id)
    .bind(&server_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Member not found"))?;
    match target_role.as_str() {
        "owner" => return Err(AppError::forbidden("The owner can't be removed")),
        "admin" if caller_role.as_deref() != Some("owner") => {
            return Err(AppError::forbidden("Only the owner can remove an admin"));
        }
        _ => {}
    }

    depart(&state, &server_id, &target_user_id).await?;
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::MemberRemove,
        Target::new("member", &target_user_id, &target_name),
        Some(json!({ "role": target_role })),
    )
    .await;
    Ok(StatusCode::NO_CONTENT)
}

/// Takes `user_id` out of the server, whether they left or were removed: their membership, their
/// place in any of its rooms, and their connections' subscriptions to its channels (checked only
/// when they were made, so they would otherwise keep bringing its messages). Then everyone hears
/// they left, their own connections included.
pub(super) async fn depart(state: &AppState, server_id: &str, user_id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM memberships WHERE user_id = ? AND server_id = ?")
        .bind(user_id)
        .bind(server_id)
        .execute(&state.db)
        .await?;

    let channels: Vec<(String, String)> =
        sqlx::query_as("SELECT id, type FROM channels WHERE server_id = ?")
            .bind(server_id)
            .fetch_all(&state.db)
            .await?;
    for (channel_id, _) in channels.iter().filter(|(_, kind)| kind == "voice") {
        crate::ws::handler::remove_from_voice(state, channel_id, user_id).await;
    }
    let channel_ids: Vec<String> = channels.into_iter().map(|(id, _)| id).collect();
    state.gateway.unsubscribe_user(user_id, &channel_ids).await;

    state
        .gateway
        .broadcast_all(&ServerEvent::MemberLeft {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
        })
        .await;
    Ok(())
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

    let (target_role, role_updated_at, target_name) =
        sqlx::query_as::<_, (String, Option<String>, String)>(
            r#"SELECT m.role, m.role_updated_at, u.username FROM memberships m
               JOIN "user" u ON u.id = m.user_id WHERE m.user_id = ? AND m.server_id = ?"#,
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
    if target_role != body.role {
        audit::record(
            &state.db,
            &server_id,
            &user.id,
            Action::MemberRoleUpdate,
            Target::new("member", &target_user_id, &target_name),
            Some(json!({ "from": target_role, "to": body.role })),
        )
        .await;
    }

    state
        .gateway
        .broadcast_all(&ServerEvent::MemberRoleUpdated {
            server_id,
            user_id: target_user_id,
            role: body.role,
        })
        .await;
    Ok(StatusCode::NO_CONTENT)
}
