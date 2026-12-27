//! Admins' side of the one-use codes (crate::account_codes): inviting someone, letting a member
//! choose a new password, and the list of both.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::account_codes::{self, Made, Order, Purpose};
use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::AppState;

/// Unused invites a server may have open at once.
pub const MAX_OPEN_INVITES: i64 = 50;
const MAX_NOTE_CHARS: usize = 64;

#[derive(Deserialize)]
pub struct InviteRequest {
    /// To tell it from the others: who it is for, say.
    #[serde(default)]
    note: Option<String>,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ListedCode {
    id: String,
    /// "invite" or "reset".
    kind: String,
    note: Option<String>,
    /// Whose password a reset sets.
    username: Option<String>,
    /// None for the server's own.
    created_by: Option<String>,
    created_at: String,
    expires_at: String,
    used_at: Option<String>,
    used_by: Option<String>,
    /// Whether whoever asked may cancel it.
    #[sqlx(default)]
    may_cancel: bool,
    /// The role of whose password a reset sets.
    #[serde(skip)]
    role: Option<String>,
}

/// A code just made, with its digits: the one time they are told.
fn made(code: Made) -> (StatusCode, Json<Value>) {
    (StatusCode::CREATED, Json(json!({ "id": code.id, "code": code.digits, "expiresAt": code.expires_at })))
}

/// GET /api/servers/{serverId}/codes
///
/// The server's codes, newest first, without their digits: open ones, and those used or expired in
/// the last week. Admins only.
pub async fn list(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<ListedCode>>> {
    let caller = admin_role(&state, &user, &server_id).await?;
    let mut codes: Vec<ListedCode> = sqlx::query_as(
        r#"SELECT c.id, c.kind, c.note, whose.username, maker.username AS created_by, c.created_at, c.expires_at,
                  c.used_at, used.username AS used_by, m.role
           FROM account_codes c
           LEFT JOIN "user" whose ON whose.id = c.user_id
           LEFT JOIN "user" maker ON maker.id = c.created_by
           LEFT JOIN "user" used ON used.id = c.used_by
           LEFT JOIN memberships m ON m.user_id = c.user_id AND m.server_id = c.server_id
           WHERE c.server_id = ? ORDER BY c.created_at DESC"#,
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    for code in &mut codes {
        code.may_cancel = code.used_at.is_none() && account_codes::may_cancel(&caller, &code.kind, code.role.as_deref());
    }
    Ok(Json(codes))
}

/// The caller's role, "owner" or "admin"; 403 for anyone else.
async fn admin_role(state: &AppState, user: &AuthUser, server_id: &str) -> AppResult<String> {
    membership::role(&state.db, &user.id, server_id)
        .await?
        .filter(|role| membership::is_admin(role))
        .ok_or_else(|| AppError::forbidden("Insufficient permissions"))
}

/// POST /api/servers/{serverId}/codes {note?}
///
/// An invite: `{id, code, expiresAt}` (201), the only time its digits are told. Admins only; at
/// most MAX_OPEN_INVITES open at once (409).
pub async fn invite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<InviteRequest>,
) -> AppResult<(StatusCode, Json<Value>)> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let note = body.note.as_deref().map(str::trim).filter(|n| !n.is_empty());
    if note.is_some_and(|n| n.chars().count() > MAX_NOTE_CHARS) {
        return Err(AppError::bad_request(format!("The note must be at most {MAX_NOTE_CHARS} characters")));
    }
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let open: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM account_codes WHERE server_id = ? AND kind = 'invite' AND used_at IS NULL AND expires_at > ?",
    )
    .bind(&server_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .fetch_one(&mut *tx)
    .await?;
    if open >= MAX_OPEN_INVITES {
        return Err(AppError::new(StatusCode::CONFLICT, "There are too many unused invites. Cancel some first."));
    }
    let order = Order {
        purpose: Purpose::Invite { server_id: Some(server_id.clone()) },
        server_id: Some(&server_id),
        created_by: Some(&user.id),
        note,
    };
    let code = account_codes::make(&mut tx, order).await?;
    tx.commit().await?;
    let target = Target { kind: "invite", id: Some(&code.id), name: note };
    audit::record(&state.db, &server_id, &user.id, Action::InviteCreate, target, None).await;
    Ok(made(code))
}

/// POST /api/servers/{serverId}/members/{userId}/password-code
///
/// A code that lets a member choose a new password without the old one, as `invite` answers; it
/// replaces any they still had open. With removal's rules (account_codes::may_reset): the owner for
/// anyone else, admins for members, nobody for the owner, whose way back in is the server's own
/// command, nor for themselves (changing it takes the old one). Whoever holds the code can sign in
/// as them, though not read their earlier DMs, so it is in the audit log.
pub async fn password_code(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, target_user_id)): Path<(String, String)>,
) -> AppResult<(StatusCode, Json<Value>)> {
    let caller = admin_role(&state, &user, &server_id).await?;
    if target_user_id == user.id {
        return Err(AppError::bad_request("Change your own password in Settings"));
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
    if !account_codes::may_reset(&caller, &target_role) {
        return Err(AppError::forbidden(match target_role.as_str() {
            "owner" => "The owner's password can only be reset on the server itself",
            _ => "Only the owner can reset an admin's password",
        }));
    }
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let order = Order {
        purpose: Purpose::Reset { user_id: target_user_id.clone() },
        server_id: Some(&server_id),
        created_by: Some(&user.id),
        note: None,
    };
    let code = account_codes::make(&mut tx, order).await?;
    tx.commit().await?;
    let target = Target::new("member", &target_user_id, &target_name);
    audit::record(&state.db, &server_id, &user.id, Action::MemberPasswordCode, target, None).await;
    Ok(made(code))
}

/// DELETE /api/servers/{serverId}/codes/{codeId}
///
/// Cancels an unused code: it stops working at once. Admins only, whoever made it, though not a
/// reset they couldn't have made (account_codes::may_cancel: 403). 404 for one that isn't there or
/// was used.
pub async fn cancel(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, code_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    let caller = admin_role(&state, &user, &server_id).await?;
    let gone = || AppError::not_found("That code is gone, or was used");
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let (kind, target_role): (String, Option<String>) = sqlx::query_as(
        "SELECT c.kind, m.role FROM account_codes c
         LEFT JOIN memberships m ON m.user_id = c.user_id AND m.server_id = c.server_id
         WHERE c.id = ? AND c.server_id = ?",
    )
    .bind(&code_id)
    .bind(&server_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(gone)?;
    if !account_codes::may_cancel(&caller, &kind, target_role.as_deref()) {
        return Err(AppError::forbidden("Only the owner can cancel that code"));
    }
    let cancelled: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        r#"DELETE FROM account_codes WHERE id = ? AND server_id = ? AND used_at IS NULL
           RETURNING note, (SELECT username FROM "user" WHERE id = user_id)"#,
    )
    .bind(&code_id)
    .bind(&server_id)
    .fetch_optional(&mut *tx)
    .await?;
    let (note, username) = cancelled.ok_or_else(gone)?;
    tx.commit().await?;
    let target = Target { kind: "invite", id: Some(&code_id), name: note.as_deref().or(username.as_deref()) };
    audit::record(&state.db, &server_id, &user.id, Action::CodeCancel, target, Some(json!({ "kind": kind }))).await;
    Ok(StatusCode::NO_CONTENT)
}
