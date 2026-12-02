//! End-to-end encryption key distribution. The server only stores and relays
//! public keys and wrapped group keys; it never sees a usable key.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPublicKeyRequest {
    public_key: String,
}

/// Clients also send a `senderId`, which is ignored: the sender is the caller.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreServerKeyRequest {
    encrypted_key: String,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WrappedKey {
    encrypted_key: String,
    sender_id: String,
}

/// Stores `user_id`'s copy of the server's group key, wrapped for them by
/// `sender_id`. Clients unwrap it with the sender's public key.
pub(crate) async fn store_wrapped_key(
    db: &sqlx::SqlitePool,
    server_id: &str,
    user_id: &str,
    encrypted_key: &str,
    sender_id: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO server_keys (server_id, user_id, encrypted_key, sender_id, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(server_id, user_id) DO UPDATE SET
           encrypted_key = excluded.encrypted_key,
           sender_id = excluded.sender_id",
    )
    .bind(server_id)
    .bind(user_id)
    .bind(encrypted_key)
    .bind(sender_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(db)
    .await?;
    Ok(())
}

async fn is_member(db: &sqlx::SqlitePool, user_id: &str, server_id: &str) -> sqlx::Result<bool> {
    Ok(membership::role(db, user_id, server_id).await?.is_some())
}

/// PUT /api/users/me/public-key
pub async fn set_public_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<SetPublicKeyRequest>,
) -> AppResult<StatusCode> {
    sqlx::query(r#"UPDATE "user" SET public_key = ? WHERE id = ?"#)
        .bind(&body.public_key)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// GET /api/users/{userId}/public-key
pub async fn get_public_key(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    Path(user_id): Path<String>,
) -> AppResult<Json<Value>> {
    let public_key: Option<String> =
        sqlx::query_scalar(r#"SELECT public_key FROM "user" WHERE id = ?"#)
            .bind(&user_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("User not found"))?;
    Ok(Json(json!({ "publicKey": public_key })))
}

/// POST /api/servers/{serverId}/keys: store my own wrapped group key.
pub async fn store_server_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<StoreServerKeyRequest>,
) -> AppResult<StatusCode> {
    if !is_member(&state.db, &user.id, &server_id).await? {
        return Err(AppError::forbidden("Not a member"));
    }
    store_wrapped_key(
        &state.db,
        &server_id,
        &user.id,
        &body.encrypted_key,
        &user.id,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// GET /api/servers/{serverId}/keys/me: my wrapped group key, or `null`.
pub async fn get_my_server_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Option<WrappedKey>>> {
    let key = sqlx::query_as(
        "SELECT encrypted_key, sender_id FROM server_keys WHERE server_id = ? AND user_id = ?",
    )
    .bind(&server_id)
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await?;
    Ok(Json(key))
}

/// POST /api/servers/{serverId}/keys/{userId}: store a group key wrapped for another member.
pub async fn share_server_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, target_user_id)): Path<(String, String)>,
    Json(body): Json<StoreServerKeyRequest>,
) -> AppResult<StatusCode> {
    if !is_member(&state.db, &user.id, &server_id).await?
        || !is_member(&state.db, &target_user_id, &server_id).await?
    {
        return Err(AppError::forbidden("Not a member"));
    }
    store_wrapped_key(
        &state.db,
        &server_id,
        &target_user_id,
        &body.encrypted_key,
        &user.id,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
