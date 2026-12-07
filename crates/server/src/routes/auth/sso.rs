//! Sign-in through Athion, using its device-code style flow: the client opens
//! the login URL from `initiate`, then polls until the user has signed in.

use axum::{
    extract::{ConnectInfo, State},
    http::{header::SET_COOKIE, HeaderMap, StatusCode},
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
    /// "reauth" for a re-auth code: Athion answers about one only to the app's own server.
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
    if !state.limits.allow(&format!("sign-in-start:{address}"), state.config.sign_in_starts_per_minute, MINUTE) {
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

/// Asks Athion about `code`, as this server's sign-in (`as_app` false) or, with the app secret,
/// as the server that started a re-auth code. Athion reports pending and expired codes in the
/// body, whatever the HTTP status.
async fn poll_athion(state: &AppState, code: &str, as_app: bool) -> AppResult<AthionPoll> {
    let athion = &state.config.athion_url;
    let mut request = state
        .http
        .post(format!("{athion}/api/auth/ide/poll"))
        .json(&json!({ "code": code }));
    if let Some(secret) = state.config.athion_app_secret.as_deref().filter(|_| as_app) {
        request = request.bearer_auth(secret);
    }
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
/// starts a Flux session. A code that confirms a key change (one this server
/// started, or one Athion says is a re-auth code) never signs in: 403.
pub async fn sso_poll(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PollRequest>,
) -> AppResult<Response> {
    let not_a_sign_in = || AppError::forbidden("That code confirms a change to someone's keys. It can't sign you in.");
    if state.reauth.started(&body.code) {
        return Err(not_a_sign_in());
    }
    let poll = poll_athion(&state, &body.code, false).await?;
    if poll.is_reauth() {
        return Err(not_a_sign_in());
    }
    if poll.status != "complete" {
        tracing::debug!("Athion poll status: {}", poll.status);
        return Ok(Json(json!({ "status": poll.status })).into_response());
    }
    let athion_user = polled_user(&state, poll).await?;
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

/// Whether `session` of `user_id` may start an approval now, counting it if so. Each computer (a
/// session that said which computer it is, sealed in the backup or not yet: one locked, setting
/// up or starting over) has a budget of its own; every session that never said (a fresh sign-in,
/// an old app) one of its own and one all of those share; and the user as a whole a ceiling, to
/// keep Athion's budget for everyone else. A computer's first starts in a minute never wait on
/// that ceiling: no other session, however many, holds off the person's own computer, as when it
/// removes the stolen one, sets up or starts over.
async fn approval_start_allowed(state: &AppState, user_id: &str, session: &str) -> AppResult<bool> {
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

/// POST /api/auth/sso/reauth/start {action, deviceId?, keyId}
///
/// A signed-in user is about to change their DM key: starts an Athion approval for exactly that
/// change (crate::reauth), on which Athion asks for their password. Only this server can start
/// one: it asks with its app secret (`ATHION_APP_SECRET`), naming the action by its id in
/// Athion's fixed list. Responds `{code, expiresAt, loginUrl}` as `initiate` does; 503 without
/// the secret; 502 if Athion refuses this server or can't ask for the password; 429 past the
/// limits (approval_start_allowed).
pub async fn sso_reauth_start(
    State(state): State<Arc<AppState>>,
    user: auth::AuthUser,
    headers: HeaderMap,
    Json(binding): Json<Binding>,
) -> AppResult<Json<InitiateResponse>> {
    if !binding.is_valid() {
        return Err(AppError::bad_request("Invalid key change"));
    }
    // A person confirms a key change now and then; a session asking all the time is held off.
    let session = auth::session_token(&headers).unwrap_or_default();
    if !approval_start_allowed(&state, &user.id, session).await? {
        return Err(too_many("Too many approvals started. Try again in a minute."));
    }
    let Some(secret) = state.config.athion_app_secret.as_deref() else {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "This Flux server can't confirm it's you yet, so your keys can't change. Ask whoever runs it.",
        ));
    };
    let athion = &state.config.athion_url;
    let action = binding.action.id();
    let response = state
        .http
        .post(format!("{athion}/api/auth/ide/initiate"))
        .bearer_auth(secret)
        .json(&json!({ "reauth": { "app": "flux", "action": action } }))
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion re-auth initiate failed: {e}");
            unavailable()
        })?;
    if response.status() == StatusCode::UNAUTHORIZED {
        tracing::error!("Athion refused this server's app secret (ATHION_APP_SECRET)");
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "Athion doesn't accept this Flux server yet, so it can't confirm it's you. Ask whoever runs it.",
        ));
    }
    if !response.status().is_success() {
        return Err(AppError::new(StatusCode::BAD_GATEWAY, "Authentication service returned an error"));
    }
    let started: AthionCode = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion re-auth initiate response: {e}");
        invalid_response()
    })?;
    let echoed = started.reauth.as_ref().map(|r| r["action"].as_str().is_none_or(|a| a == action));
    if echoed == Some(false) {
        return Err(invalid_response());
    }
    if echoed.is_none() {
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
    let poll = poll_athion(&state, &body.code, true).await?;
    if poll.status == "forbidden" {
        tracing::error!("Athion refused this server's app secret (ATHION_APP_SECRET) on a re-auth poll");
        state.reauth.finish(&body.code);
        return Err(AppError::forbidden("Athion doesn't accept this Flux server, so it can't confirm it's you"));
    }
    if poll.status != "complete" {
        return Ok(Json(json!({ "status": poll.status })));
    }
    if !poll.reauthenticated {
        state.reauth.finish(&body.code);
        return Err(AppError::forbidden("Athion didn't ask for your password, so that isn't a confirmation"));
    }
    let athion_user = polled_user(&state, poll).await?;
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
