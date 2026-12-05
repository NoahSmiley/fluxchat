//! Users' public identity keys, which clients use to derive DM keys
//! (docs/ARCHITECTURE.md, "End-to-end encryption"). The server only stores and
//! hands them out; private keys never leave the devices.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPublicKeyRequest {
    public_key: String,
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
