//! Sign-in through Athion, using its device-code style flow: the client opens
//! the login URL from `initiate`, then polls until the user has signed in.

use axum::{
    extract::State,
    http::{header::SET_COOKIE, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use super::provision::{self, DefaultServer};
use super::{SessionResponse, SessionUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
struct AthionCode {
    code: String,
    #[serde(rename = "expiresAt")]
    expires_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitiateResponse {
    code: String,
    expires_at: String,
    login_url: String,
}

#[derive(Deserialize)]
pub struct PollRequest {
    code: String,
}

#[derive(Deserialize)]
struct AthionPoll {
    status: String,
    token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AthionUser {
    email: String,
    display_name: String,
}

fn unavailable() -> AppError {
    AppError::new(
        StatusCode::BAD_GATEWAY,
        "Authentication service unavailable",
    )
}

fn invalid_response() -> AppError {
    AppError::new(
        StatusCode::BAD_GATEWAY,
        "Invalid response from authentication service",
    )
}

/// POST /api/auth/sso/initiate
pub async fn sso_initiate(State(state): State<Arc<AppState>>) -> AppResult<Json<InitiateResponse>> {
    let athion = &state.config.athion_url;
    let response = state
        .http
        .post(format!("{athion}/api/auth/ide/initiate"))
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion SSO initiate failed: {e}");
            unavailable()
        })?;
    if !response.status().is_success() {
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "Authentication service returned an error",
        ));
    }
    let AthionCode { code, expires_at } = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion initiate response: {e}");
        invalid_response()
    })?;

    Ok(Json(InitiateResponse {
        login_url: format!("{athion}/auth/ide-login?code={code}&app=flux"),
        code,
        expires_at,
    }))
}

/// POST /api/auth/sso/poll
///
/// While the user has not finished signing in, responds `{"status": ...}` with
/// Athion's status. Once they have, finds or creates their local account and
/// starts a Flux session.
pub async fn sso_poll(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PollRequest>,
) -> AppResult<Response> {
    let athion = &state.config.athion_url;
    let response = state
        .http
        .post(format!("{athion}/api/auth/ide/poll"))
        .json(&json!({ "code": body.code }))
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion SSO poll failed: {e}");
            unavailable()
        })?;
    // Athion reports pending and expired codes in the body, whatever the HTTP status.
    let poll: AthionPoll = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion poll response: {e}");
        invalid_response()
    })?;
    if poll.status != "complete" {
        tracing::debug!("Athion poll status: {}", poll.status);
        return Ok(Json(json!({ "status": poll.status })).into_response());
    }
    let athion_token = poll.token.ok_or_else(|| {
        AppError::new(
            StatusCode::BAD_GATEWAY,
            "Auth completed but no token received",
        )
    })?;

    let athion_user = athion_user(&state, &athion_token).await?;
    let email = athion_user.email.trim().to_lowercase();
    let display_name = athion_user.display_name.trim();

    let mut tx = state.db.begin().await?;
    let (user, new_membership) = match provision::find_by_email(&mut tx, &email).await? {
        Some(user) => (user, None),
        None => {
            let username = provision::unique_username(&mut tx, display_name).await?;
            let user = provision::create_user(&mut tx, &email, display_name, &username).await?;
            let server = provision::join_default_server(&mut tx, &user.id).await?;
            if let DefaultServer::Founded(server_id) = &server {
                create_lobby(&mut tx, server_id).await?;
            }
            (user, Some(server))
        }
    };
    link_athion_account(&mut tx, &user.id, &email).await?;
    tx.commit().await?;

    if let Some(server) = new_membership {
        state
            .gateway
            .broadcast_all(
                &ServerEvent::MemberJoined {
                    server_id: server.id().to_string(),
                    user_id: user.id.clone(),
                    username: user.username.clone(),
                    image: None,
                    role: server.role().to_string(),
                    ring_style: "default".to_string(),
                    ring_spin: false,
                    ring_pattern_seed: None,
                    banner_css: None,
                    banner_pattern_seed: None,
                },
                None,
            )
            .await;
    }

    let token = auth::create_session(&state.db, &user.id).await?;
    let cookie = auth::session_cookie(&token)?;
    let body = SessionResponse {
        user: SessionUser {
            id: user.id,
            email,
            username: user.username,
            image: user.image,
        },
        token,
    };
    Ok(([(SET_COOKIE, cookie)], Json(body)).into_response())
}

/// The Athion account behind a token, which also proves the token is genuine.
async fn athion_user(state: &AppState, token: &str) -> AppResult<AthionUser> {
    let response = state
        .http
        .get(format!("{}/api/auth/ide/me", state.config.athion_url))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion /ide/me request failed: {e}");
            unavailable()
        })?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        tracing::error!("Athion /ide/me returned {status}: {body}");
        return Err(AppError::unauthorized("Failed to validate authentication"));
    }
    response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion /ide/me response: {e}");
        invalid_response()
    })
}

/// The first server gets a Lobby room alongside #general.
async fn create_lobby(conn: &mut sqlx::SqliteConnection, server_id: &str) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, parent_id, position, is_room, created_at)
         VALUES (?, ?, 'Lobby', 'voice', NULL, 1, 1, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(server_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(conn)
    .await?;
    Ok(())
}

/// Records that the user signs in through Athion, unless already recorded.
async fn link_athion_account(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    email: &str,
) -> sqlx::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "account" (id, userId, accountId, providerId, createdAt, updatedAt)
           SELECT ?1, ?2, ?3, 'athion', ?4, ?4
           WHERE NOT EXISTS (SELECT 1 FROM "account" WHERE userId = ?2 AND providerId = 'athion')"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(email)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(())
}
