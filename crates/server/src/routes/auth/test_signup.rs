use axum::{extract::State, http::StatusCode, Json};
use serde::Deserialize;
use std::sync::Arc;

use super::provision;
use super::{SessionResponse, SessionUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::AppState;

#[derive(Deserialize)]
pub struct TestSignupRequest {
    email: String,
    username: String,
}

/// Test deployments use auth secrets like "e2e-test-secret". Only a prefix
/// counts: a random production secret can contain "e2e" (a hex one does about
/// 1.5% of the time), and this endpoint signs anyone in as any email.
fn is_test_deployment(auth_secret: &str) -> bool {
    auth_secret.starts_with("e2e-") || auth_secret.starts_with("test-")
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
