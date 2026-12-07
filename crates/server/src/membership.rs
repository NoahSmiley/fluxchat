//! Server membership and role checks.

use std::collections::HashSet;

use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};

/// The user's role in the server (`owner`, `admin` or `member`), or `None` if
/// they are not a member.
pub async fn role(db: &SqlitePool, user_id: &str, server_id: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ? AND server_id = ?")
        .bind(user_id)
        .bind(server_id)
        .fetch_optional(db)
        .await
}

pub fn is_admin(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

/// The caller's role, or 403 if they are not a member of the server.
pub async fn require_member(db: &SqlitePool, user_id: &str, server_id: &str) -> AppResult<String> {
    role(db, user_id, server_id)
        .await?
        .ok_or_else(|| AppError::forbidden("Not a member of this server"))
}

/// 403 unless the caller is the server's owner or an admin.
pub async fn require_admin(db: &SqlitePool, user_id: &str, server_id: &str) -> AppResult<()> {
    match role(db, user_id, server_id).await? {
        Some(role) if is_admin(&role) => Ok(()),
        _ => Err(AppError::forbidden("Insufficient permissions")),
    }
}

/// Whether the user belongs to the server that owns the channel. `None` if the
/// channel does not exist.
pub async fn can_access_channel(
    db: &SqlitePool,
    user_id: &str,
    channel_id: &str,
) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM memberships m WHERE m.server_id = c.server_id AND m.user_id = ?)
         FROM channels c WHERE c.id = ?",
    )
    .bind(user_id)
    .bind(channel_id)
    .fetch_optional(db)
    .await
}

/// Whether the user is the owner or an admin of the server that owns the channel.
pub async fn is_channel_admin(
    db: &SqlitePool,
    user_id: &str,
    channel_id: &str,
) -> sqlx::Result<bool> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT m.role FROM memberships m JOIN channels c ON c.server_id = m.server_id
         WHERE c.id = ? AND m.user_id = ?",
    )
    .bind(channel_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(role.as_deref().is_some_and(is_admin))
}

/// 404 if the channel does not exist, 403 if the caller is not a member of its server.
pub async fn require_channel_access(
    db: &SqlitePool,
    user_id: &str,
    channel_id: &str,
) -> AppResult<()> {
    match can_access_channel(db, user_id, channel_id).await? {
        Some(true) => Ok(()),
        Some(false) => Err(AppError::forbidden("Not a member of this server")),
        None => Err(AppError::not_found("Channel not found")),
    }
}

/// Everyone in the server that owns the channel.
pub async fn channel_server_members(
    db: &SqlitePool,
    channel_id: &str,
) -> sqlx::Result<HashSet<String>> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT m.user_id FROM memberships m JOIN channels c ON c.server_id = m.server_id WHERE c.id = ?",
    )
    .bind(channel_id)
    .fetch_all(db)
    .await?;
    Ok(ids.into_iter().collect())
}
