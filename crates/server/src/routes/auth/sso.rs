//! Sign-in through Athion, using its device-code style flow: the client opens
//! the login URL from `initiate`, then polls until the user has signed in.

use axum::{
    extract::State,
    http::{header::SET_COOKIE, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use super::provision;
use super::{SessionResponse, SessionUser};
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::reauth::Binding;
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Deserialize)]
struct AthionCode {
    code: String,
    #[serde(rename = "expiresAt")]
    expires_at: String,
    /// Athion's echo of a re-auth request: an Athion that doesn't know re-auth codes leaves it out.
    #[serde(default)]
    reauth: Option<serde_json::Value>,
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
    /// The person entered their Athion password for this code (re-auth codes only).
    #[serde(default)]
    reauthenticated: bool,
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
    let AthionCode { code, expires_at, .. } = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion initiate response: {e}");
        invalid_response()
    })?;

    Ok(Json(InitiateResponse {
        login_url: format!("{athion}/auth/ide-login?code={code}&app=flux"),
        code,
        expires_at,
    }))
}

/// Asks Athion about `code`: its status while the person hasn't approved, else the Athion
/// account that did, and whether they entered their password for it.
async fn poll_athion(state: &AppState, code: &str) -> AppResult<Result<(AthionUser, bool), String>> {
    let athion = &state.config.athion_url;
    let response = state
        .http
        .post(format!("{athion}/api/auth/ide/poll"))
        .json(&json!({ "code": code }))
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
        return Ok(Err(poll.status));
    }
    let athion_token = poll.token.ok_or_else(|| {
        AppError::new(
            StatusCode::BAD_GATEWAY,
            "Auth completed but no token received",
        )
    })?;
    Ok(Ok((athion_user(state, &athion_token).await?, poll.reauthenticated)))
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
    let athion_user = match poll_athion(&state, &body.code).await? {
        Ok((athion_user, _)) => athion_user,
        Err(status) => return Ok(Json(json!({ "status": status })).into_response()),
    };
    let email = athion_user.email.trim().to_lowercase();
    let display_name = athion_user.display_name.trim();

    let mut tx = state.db.begin().await?;
    let (user, new_membership) = match provision::find_by_email(&mut tx, &email).await? {
        Some(user) => (user, None),
        None => {
            let username = provision::unique_username(&mut tx, display_name).await?;
            let user = provision::create_user(&mut tx, &email, display_name, &username).await?;
            let (server_id, role) = provision::join_default_server(&mut tx, &user.id).await?;
            if role == "owner" {
                create_lobby(&mut tx, &server_id).await?;
            }
            (user, Some((server_id, role)))
        }
    };
    link_athion_account(&mut tx, &user.id, &email).await?;
    tx.commit().await?;

    if let Some((server_id, role)) = new_membership {
        state
            .gateway
            .broadcast_all(&ServerEvent::MemberJoined {
                server_id,
                user_id: user.id.clone(),
                username: user.username.clone(),
                image: None,
                role: role.to_string(),
            })
            .await;
    }

    let token = auth::create_session(&state.db, &user.id).await?;
    let cookie = auth::session_cookie(&token)?;
    let body = SessionResponse {
        user: SessionUser {
            id: user.id,
            email,
            username: user.username,
            image: crate::profile_images::public(&state.config.public_url, user.image),
        },
        token,
    };
    Ok(([(SET_COOKIE, cookie)], Json(body)).into_response())
}

/// POST /api/auth/sso/reauth/start {action, deviceId?, keyId}
///
/// A signed-in user is about to change their DM key: starts an Athion approval for exactly that
/// change (crate::reauth), on which Athion asks for their password. Responds `{code, expiresAt,
/// loginUrl}` as `initiate` does; 502 if Athion can't ask for the password.
pub async fn sso_reauth_start(
    State(state): State<Arc<AppState>>,
    user: auth::AuthUser,
    headers: HeaderMap,
    Json(binding): Json<Binding>,
) -> AppResult<Json<InitiateResponse>> {
    if !binding.is_valid() {
        return Err(AppError::bad_request("Invalid key change"));
    }
    let athion = &state.config.athion_url;
    let response = state
        .http
        .post(format!("{athion}/api/auth/ide/initiate"))
        .json(&json!({ "reauth": { "action": binding.action.phrase() } }))
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion re-auth initiate failed: {e}");
            unavailable()
        })?;
    if !response.status().is_success() {
        return Err(AppError::new(StatusCode::BAD_GATEWAY, "Authentication service returned an error"));
    }
    let started: AthionCode = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion re-auth initiate response: {e}");
        invalid_response()
    })?;
    if started.reauth.is_none() {
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "Athion can't ask for your password yet, so Flux can't confirm it's you. Try again later.",
        ));
    }
    let session = auth::session_token(&headers).unwrap_or_default();
    state
        .reauth
        .start(&started.code, &user.id, session, binding, state.config.reauth_window * 3);
    Ok(Json(InitiateResponse {
        login_url: format!("{athion}/auth/ide-login?code={}&app=flux", started.code),
        code: started.code,
        expires_at: started.expires_at,
    }))
}

/// POST /api/auth/sso/reauth {code}
///
/// The approval started with `reauth/start`. Until the person has given it, responds
/// `{"status": ...}` with Athion's status. Then, if they entered their Athion password for it
/// and that Athion account is this user's (the same email sign-in matches on),
/// `{"status": "complete", "grant": ...}`: the one key change it was started for, by this
/// session, once, for a few minutes.
pub async fn sso_reauth(
    State(state): State<Arc<AppState>>,
    user: auth::AuthUser,
    headers: HeaderMap,
    Json(body): Json<PollRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let Some(binding) = state.reauth.pending(&body.code, &user.id, session) else {
        return Err(AppError::bad_request("That approval wasn't started here. Start it again."));
    };
    let athion_user = match poll_athion(&state, &body.code).await? {
        Ok((athion_user, true)) => athion_user,
        Ok((_, false)) => {
            state.reauth.finish(&body.code);
            return Err(AppError::forbidden("Athion didn't ask for your password, so that isn't a confirmation"));
        }
        Err(status) => return Ok(Json(json!({ "status": status }))),
    };
    let email: String = sqlx::query_scalar(r#"SELECT email FROM "user" WHERE id = ?"#)
        .bind(&user.id)
        .fetch_one(&state.db)
        .await?;
    if athion_user.email.trim().to_lowercase() != email.trim().to_lowercase() {
        return Err(AppError::forbidden(
            "That Athion account isn't the one this Flux account signs in with",
        ));
    }
    state.reauth.finish(&body.code);
    let grant = state
        .reauth
        .issue(&user.id, session, binding, state.config.reauth_window);
    Ok(Json(json!({ "status": "complete", "grant": grant })))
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
