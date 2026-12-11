mod password;
mod provision;
mod session;
mod setup_code;
mod sso;

pub use password::{
    change as password_change, confirm as password_confirm, confirm_upgrade as password_confirm_upgrade,
    first as password_first, login as password_login, prelogin as password_prelogin, upgrade as password_upgrade,
    vault as password_vault, vault_replace as password_vault_replace, vault_status as password_vault_status,
    VaultStatuses,
};
pub use session::{get_session, sign_out};
pub use setup_code::{claim as setup_code_claim, password_token as setup_code_password, redeem as setup_code_redeem};
pub use sso::{sso_initiate, sso_poll};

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
/// A grant for a DM key change (crate::reauth) without the Athion password (password::confirm),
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
/// Signs in (creating the user if needed) without SSO, for end-to-end tests.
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

    let mut tx = state.db.begin().await?;
    let user = match provision::find_by_email(&mut tx, &email).await? {
        Some(user) => user,
        None => {
            let user = provision::create_user(&mut tx, &email, username, username).await?;
            provision::join_default_server(&mut tx, &user.id).await?;
            user
        }
    };
    tx.commit().await?;

    let token = auth::create_session(&state.db, &user.id).await?;
    Ok(Json(SessionResponse {
        user: SessionUser {
            id: user.id,
            email,
            username: user.username,
            image: crate::profile_images::public(&state.config.public_url, user.image),
        },
        token,
    }))
}
