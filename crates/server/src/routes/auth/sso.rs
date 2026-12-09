//! Sign-in through Athion, using its device-code style flow: the client opens
//! the login URL from `initiate`, then polls until the user has signed in. The iPhone app signs
//! in this way; the desktop app signs in with the Athion password (super::password).

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::time::Duration;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use super::provision;
use crate::error::{AppError, AppResult};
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
    /// The person entered their Athion password for this code (re-auth codes only).
    #[serde(default)]
    reauthenticated: bool,
    /// "reauth" for a re-auth code, which confirms a change for some app (Flux no longer starts
    /// any: it confirms with the password, super::password).
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    reauth: Option<serde_json::Value>,
}

impl AthionPoll {
    /// A code that confirms a change, which never signs anyone in.
    fn is_reauth(&self) -> bool {
        self.kind.as_deref() == Some("reauth") || self.reauth.is_some() || self.reauthenticated
    }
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

const MINUTE: Duration = Duration::from_secs(60);

fn too_many(message: &str) -> AppError {
    AppError::new(StatusCode::TOO_MANY_REQUESTS, message)
}

/// POST /api/auth/sso/initiate
///
/// Asks Athion with this server's app secret when it has one: every sign-in comes from this one
/// server, and Athion counts requests with an app's secret against that app (300 a minute), not
/// against the address they come from (30). So each address may start only so many a minute
/// here (`sign_in_starts_per_minute`, 429 past it): nobody can use up Flux's budget at Athion.
pub async fn sso_initiate(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> AppResult<Json<InitiateResponse>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr), &state.config.trusted_proxies);
    let bucket = crate::limits::address_bucket(&address);
    if !state.limits.allow(&format!("sign-in-start:{bucket}"), state.config.sign_in_starts_per_minute, MINUTE) {
        return Err(too_many("Too many sign-ins from here. Try again in a minute."));
    }
    let athion = &state.config.athion_url;
    let mut request = state.http.post(format!("{athion}/api/auth/ide/initiate"));
    if let Some(secret) = state.config.athion_app_secret.as_deref() {
        request = request.bearer_auth(secret);
    }
    let response = request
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

/// Asks Athion about the sign-in `code`. Athion reports pending and expired codes in the body,
/// whatever the HTTP status.
async fn poll_athion(state: &AppState, code: &str) -> AppResult<AthionPoll> {
    let athion = &state.config.athion_url;
    let request = state
        .http
        .post(format!("{athion}/api/auth/ide/poll"))
        .json(&json!({ "code": code }));
    let response = request.send().await.map_err(|e| {
        tracing::error!("Athion SSO poll failed: {e}");
        unavailable()
    })?;
    response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion poll response: {e}");
        invalid_response()
    })
}

/// The Athion account a completed poll signed in as.
async fn polled_user(state: &AppState, poll: AthionPoll) -> AppResult<AthionUser> {
    let athion_token = poll.token.ok_or_else(|| {
        AppError::new(
            StatusCode::BAD_GATEWAY,
            "Auth completed but no token received",
        )
    })?;
    athion_user(state, &athion_token).await
}

/// POST /api/auth/sso/poll
///
/// While the user has not finished signing in, responds `{"status": ...}` with
/// Athion's status. Once they have, finds or creates their local account and
/// starts a Flux session, after taking in the account's vault epoch from Athion
/// (password::epoch_before_sign_in), so a password change from before doesn't end
/// it later. A code that confirms a change (one Athion says is a re-auth code)
/// never signs in: 403.
pub async fn sso_poll(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<PollRequest>,
) -> AppResult<Response> {
    let poll = poll_athion(&state, &body.code).await?;
    if poll.is_reauth() {
        return Err(AppError::forbidden("That code confirms a change to someone's keys. It can't sign you in."));
    }
    if poll.status != "complete" {
        tracing::debug!("Athion poll status: {}", poll.status);
        return Ok(Json(json!({ "status": poll.status })).into_response());
    }
    let athion_user = polled_user(&state, poll).await?;
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr), &state.config.trusted_proxies);
    let signing_in = provision::account(&state, &athion_user.email, &athion_user.display_name).await?;
    super::password::epoch_before_sign_in(&state, &signing_in.user.id, &signing_in.email, &address).await?;
    provision::signed_in(provision::start_session(&state, signing_in).await?)
}

/// Whether `session` of `user_id` may confirm it's the person now (each confirmation asks Athion
/// to check the password: super::password), counting it if so. Each computer (a session that said
/// which computer it is, sealed in the backup or not yet: one locked, setting up or starting over)
/// has a budget of its own; every session that never said (a fresh sign-in, an old app) one of its
/// own and one all of those share; and the user as a whole a ceiling, to keep Athion's budget for
/// everyone else. A computer's first confirmations in a minute never wait on that ceiling: no
/// other session, however many, holds off the person's own computer, as when it removes the stolen
/// one, sets up or starts over.
pub(super) async fn approval_start_allowed(state: &AppState, user_id: &str, session: &str) -> AppResult<bool> {
    let (limits, config) = (&state.limits, &state.config);
    let computer = crate::routes::keys::bound_device(&state.db, user_id, session).await?;
    let own = match &computer {
        Some(device) => format!("approval-start:computer:{user_id}:{device}"),
        None => format!("approval-start:session:{}", STANDARD.encode(Sha256::digest(session.as_bytes()))),
    };
    let others = computer.is_none().then(|| format!("approval-start:others:{user_id}"));
    let ceiling = format!("approval-start:user:{user_id}");
    let reserved = computer.is_some() && !limits.reached(&own, config.approval_starts_reserved_per_minute, MINUTE);
    if limits.reached(&own, config.approval_starts_per_minute, MINUTE)
        || others.as_deref().is_some_and(|k| limits.reached(k, config.approval_starts_by_others_per_minute, MINUTE))
        || (!reserved && limits.reached(&ceiling, config.approval_starts_per_user_per_minute, MINUTE))
    {
        return Ok(false);
    }
    for key in [Some(own), others, Some(ceiling)].into_iter().flatten() {
        limits.count(&key, MINUTE);
    }
    Ok(true)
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
