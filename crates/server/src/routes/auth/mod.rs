mod codes;
mod password;
mod provision;
mod session;

pub use codes::{check as code_check, join as code_join, reset as code_reset, WRONG_PER_HOUR};
pub use password::{
    change as password_change, confirm as password_confirm, login as password_login, prelogin as password_prelogin,
    vault as password_vault, vault_replace as password_vault_replace, vault_status as password_vault_status,
};
pub(crate) use provision::username_owner;
pub use session::{get_session, sign_out};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth;
use crate::error::{AppError, AppResult};
use crate::AppState;

/// The response to a successful sign-in.
#[derive(Serialize)]
pub struct SessionResponse {
    user: SessionUser,
    token: String,
}

#[derive(Serialize)]
pub struct SessionUser {
    id: String,
    email: String,
    username: String,
    image: Option<String>,
}

#[derive(Deserialize)]
pub struct TestSignupRequest {
    email: String,
    username: String,
}

/// Test deployments use auth secrets like "e2e-test-secret". Only a prefix
/// counts: a random production secret can contain "e2e" (a hex one does about
/// 1.5% of the time), and this endpoint signs anyone in as any email. Polls take
/// a duration in seconds there too (crate::polls).
pub(crate) fn is_test_deployment(auth_secret: &str) -> bool {
    auth_secret.starts_with("e2e-") || auth_secret.starts_with("test-")
}

/// POST /api/auth/test-reauth
///
/// A grant for a DM key change (crate::reauth) without the password (password::confirm),
/// for end-to-end tests and local development. Only exists in test deployments, like test-signup.
pub async fn test_reauth(
    State(state): State<Arc<AppState>>,
    user: auth::AuthUser,
    headers: HeaderMap,
    Json(binding): Json<crate::reauth::Binding>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_test_deployment(&state.config.auth_secret) {
        return Err(AppError::new(StatusCode::NOT_FOUND, "not found"));
    }
    if !binding.is_valid() {
        return Err(AppError::bad_request("Invalid key change"));
    }
    let session = auth::session_token(&headers).unwrap_or_default();
    let grant = state
        .reauth
        .issue(&user.id, session, binding, state.config.reauth_window);
    Ok(Json(
        serde_json::json!({ "status": "complete", "grant": grant }),
    ))
}

/// POST /api/auth/test-signup
///
/// Signs in (creating the user if needed) without a password, for end-to-end tests.
/// Only exists in test deployments.
pub async fn test_signup(
    State(state): State<Arc<AppState>>,
    Json(body): Json<TestSignupRequest>,
) -> AppResult<Json<SessionResponse>> {
    if !is_test_deployment(&state.config.auth_secret) {
        return Err(AppError::new(StatusCode::NOT_FOUND, "not found"));
    }

    let email = body.email.trim().to_lowercase();
    let username = body.username.trim();

    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let user_id = match provision::find_by_email(&mut tx, &email).await? {
        Some(user_id) => user_id,
        None => {
            let user_id = provision::create_user(&mut tx, &email, username).await?;
            provision::join_server(&mut tx, &user_id, None).await?;
            user_id
        }
    };
    let session = provision::start_session(&state, &mut tx, &user_id).await?;
    tx.commit().await?;
    Ok(Json(session))
}
