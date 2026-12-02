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

/// POST /api/auth/test-signup
///
/// Signs in (creating the user if needed) without SSO, for end-to-end tests.
/// Only exists when the auth secret marks a test deployment.
pub async fn test_signup(
    State(state): State<Arc<AppState>>,
    Json(body): Json<TestSignupRequest>,
) -> AppResult<Json<SessionResponse>> {
    let secret = &state.config.auth_secret;
    if !secret.contains("e2e") && !secret.contains("test") {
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
            image: user.image,
        },
        token,
    }))
}
