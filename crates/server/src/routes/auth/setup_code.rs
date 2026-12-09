//! Joining with a setup code (docs/ARCHITECTURE.md, "Authentication"). The owner adds a member
//! on Athion and hands them a 12-digit code; typed into Flux, it signs them in, with no browser
//! and no password. This server redeems it with Athion, server to server, with its app secret.
//!
//! The app makes a secret of its own, the password token, and sends with the code only a
//! commitment to it (a SHA-256, of the credential that is itself the SHA-256 of the token). Athion
//! keeps it: the credential then lets the member choose their Athion password in Flux
//! (super::password, `first`) before they set up their DM keys, which the password opens. This
//! server passes on what the app sends and checks only its shape.
//!
//! Members who joined before the app kept a token (Flux 0.7) have no password and nothing to
//! choose one with: a new code from the owner, typed while signed in (`claim`), is spent for the
//! session's own account only and registers a new commitment. The code stays the proof: a session
//! alone never chooses a password.

use axum::{
    extract::{ConnectInfo, State},
    http::{header::SET_COOKIE, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use super::provision;
use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::AppState;

/// Codes one address may try a minute, and an hour, before this server asks Athion. Athion's own
/// limit is 100 failed tries an hour for everyone, which bounds guessing however many addresses
/// try; these keep one address from spending all of it at once.
pub const TRIES_PER_MINUTE: usize = 5;
pub const TRIES_PER_HOUR: usize = 20;

/// Password-token checks and uses (this module's `password_token`, super::password's `first`) one
/// session may ask for a minute.
const ASKS_PER_MINUTE: usize = 10;

const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(3600);

/// The 12 digits of a code as people type it: spaces and dashes don't count; anything else is no code.
pub fn read_code(input: &str) -> Option<String> {
    let digits: String = input.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    (digits.len() == 12 && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

/// A SHA-256 as 64 lowercase hex digits, the form the app sends its secrets' hashes in.
pub(super) fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether `session` may ask about a password token now (ASKS_PER_MINUTE), counting it if so.
pub(super) fn may_ask(state: &AppState, session: &str) -> bool {
    let key = format!("setup-pass:{}", STANDARD.encode(Sha256::digest(session.as_bytes())));
    state.limits.allow(&key, ASKS_PER_MINUTE, MINUTE)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemRequest {
    code: String,
    /// The commitment to the app's password token: a SHA-256, hex (only its shape is checked).
    password_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AthionMember {
    email: String,
    display_name: String,
    /// Whether Athion kept the password token (only for an account without a password).
    #[serde(default)]
    password_token: bool,
}

#[derive(Deserialize)]
struct AthionRefusal {
    #[serde(default)]
    reason: String,
}

fn refusal(status: StatusCode, message: &str) -> AppError {
    AppError::new(status, message)
}

/// What the person is told when Athion turns a code down, by Athion's reason.
fn refused(reason: &str) -> AppError {
    match reason {
        "used" => refusal(StatusCode::GONE, "That code was already used. Ask for a new one."),
        "expired" => refusal(StatusCode::GONE, "That code has expired. Ask for a new one."),
        "revoked" => refusal(StatusCode::GONE, "That code no longer works. Ask for a new one."),
        "busy" => refusal(StatusCode::TOO_MANY_REQUESTS, "Too many tries. Try again later."),
        _ => refusal(StatusCode::NOT_FOUND, "That code isn't right. Check it and try again."),
    }
}

fn not_accepted() -> AppError {
    AppError::new(
        StatusCode::BAD_GATEWAY,
        "Athion doesn't accept this Flux server yet, so codes can't be used. Sign in with Athion instead.",
    )
}

fn unavailable() -> AppError {
    AppError::new(StatusCode::BAD_GATEWAY, "Athion can't be reached. Try again in a minute.")
}

/// Counts a code try from `address` against TRIES_PER_MINUTE and TRIES_PER_HOUR; 429 past them.
fn count_try(state: &AppState, address: &str) -> AppResult<()> {
    let bucket = crate::limits::address_bucket(address);
    let (minute, hour) = (format!("setup-code:minute:{bucket}"), format!("setup-code:hour:{bucket}"));
    if state.limits.reached(&minute, TRIES_PER_MINUTE, MINUTE) || state.limits.reached(&hour, TRIES_PER_HOUR, HOUR) {
        return Err(refused("busy"));
    }
    state.limits.count(&minute, MINUTE);
    state.limits.count(&hour, HOUR);
    Ok(())
}

/// Asks Athion to spend `body`'s code, with this server's app secret: only a code of `for_email`'s
/// account, when given (the account a session is for). Whose code it was, or what to tell the
/// person. The code and the commitment are checked here first: what isn't one never reaches Athion.
async fn spend(state: &AppState, body: &RedeemRequest, for_email: Option<&str>) -> AppResult<AthionMember> {
    let Some(code) = read_code(&body.code) else {
        return Err(refused("invalid"));
    };
    if !is_digest(&body.password_token) {
        return Err(AppError::bad_request("Invalid request"));
    }
    let Some(secret) = state.config.athion_app_secret.as_deref() else {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "This Flux server can't take codes yet. Sign in with Athion instead.",
        ));
    };

    let mut ask = json!({ "code": code, "passwordToken": body.password_token });
    if let Some(email) = for_email {
        ask["email"] = json!(email);
    }
    let response = state
        .http
        .post(format!("{}/api/auth/setup-code/redeem", state.config.athion_url))
        .bearer_auth(secret)
        .json(&ask)
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion setup code redeem failed: {e}");
            unavailable()
        })?;
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        tracing::error!("Athion refused this server's app secret (ATHION_APP_SECRET) for a setup code");
        return Err(not_accepted());
    }
    if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE | StatusCode::TOO_MANY_REQUESTS) {
        let AthionRefusal { reason } = response.json().await.unwrap_or(AthionRefusal { reason: String::new() });
        return Err(refused(&reason));
    }
    if !status.is_success() {
        tracing::error!("Athion setup code redeem returned {status}");
        return Err(unavailable());
    }
    response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion's setup code answer: {e}");
        unavailable()
    })
}

/// POST /api/auth/setup-code {code, passwordToken}
///
/// Signs in with a setup code: asks Athion to spend it (with this server's app secret), then signs
/// in the account it belongs to exactly as Athion sign-in does. `{user, token, passwordToken}` and
/// the session cookie, as sign-in answers, plus whether Athion kept the password token. (A `pass`
/// that apps from before send is ignored: it approved setting up DM keys, which the password does
/// now.) Each address gets TRIES_PER_MINUTE and TRIES_PER_HOUR (429); a code Athion turns down is
/// 404 or 410 with what to do; 503 without the app secret; 502 if Athion refuses this server or
/// can't be reached.
pub async fn redeem(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<RedeemRequest>,
) -> AppResult<Response> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr), &state.config.trusted_proxies);
    count_try(&state, &address)?;
    let member = spend(&state, &body, None).await?;

    let signing_in = provision::account(&state, &member.email, &member.display_name).await?;
    super::password::epoch_before_sign_in(&state, &signing_in.user.id, &signing_in.email, &address).await?;
    let session = provision::start_session(&state, signing_in).await?;
    let cookie = auth::session_cookie(&session.token)?;
    let reply = json!({ "user": session.user, "token": session.token, "passwordToken": member.password_token });
    Ok(([(SET_COOKIE, cookie)], Json(reply)).into_response())
}

/// POST /api/auth/setup-code/claim {code, passwordToken}
///
/// A setup code typed by someone already signed in, whose account has no password and whose app
/// holds no password token (they joined in Flux before it kept one): asks Athion to spend the code
/// for the session's own account only (its email, which Athion checks the code against) and to keep
/// the commitment to the app's new password token, as `redeem` does. `{passwordToken}`: whether
/// Athion kept it (not when the account has a password). It signs nobody in and changes nothing
/// about the session: the member then chooses the password (super::password, `first`) with the
/// credential, as after `redeem`. Another account's code is refused as a wrong one (404, and left
/// as it was at Athion). The address's tries count as `redeem`'s; 401 without a session; 503
/// without the app secret, 502 if Athion refuses this server or can't be reached, or answers for
/// another account.
pub async fn claim(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<RedeemRequest>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr), &state.config.trusted_proxies);
    count_try(&state, &address)?;
    let email = super::password::email_of(&state, &user.id).await?;
    let member = spend(&state, &body, Some(&email)).await?;
    if member.email.trim().to_lowercase() != email {
        tracing::error!("Athion spent a setup code for another account than the session's");
        return Err(unavailable());
    }
    Ok(Json(json!({ "passwordToken": member.password_token })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordTokenRequest {
    /// The commitment to the app's password token: a SHA-256, hex (only its shape is checked).
    password_token: String,
}

/// POST /api/auth/setup-code/password {passwordToken}
///
/// Whether Athion still takes the app's password token (by its hash), `{usable}`: only while the
/// member hasn't chosen a password, so the app offers "Choose a password" only then. 503 without
/// the app secret, 502 if Athion refuses this server or can't be reached.
pub async fn password_token(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<PasswordTokenRequest>,
) -> AppResult<Json<Value>> {
    if !may_ask(&state, auth::session_token(&headers).unwrap_or_default()) {
        return Err(refused("busy"));
    }
    if !is_digest(&body.password_token) {
        return Err(AppError::bad_request("Invalid request"));
    }
    let Some(secret) = state.config.athion_app_secret.as_deref() else {
        return Err(AppError::new(StatusCode::SERVICE_UNAVAILABLE, "This Flux server can't ask Athion yet"));
    };
    let response = state
        .http
        .post(format!("{}/api/auth/setup-code/password", state.config.athion_url))
        .bearer_auth(secret)
        .json(&json!({ "passwordToken": body.password_token }))
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion password token check failed: {e}");
            unavailable()
        })?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(not_accepted());
    }
    if !response.status().is_success() {
        return Err(unavailable());
    }
    let answer: Value = response.json().await.map_err(|_| unavailable())?;
    Ok(Json(json!({ "usable": answer["usable"] == true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_twelve_digits_however_it_is_spaced() {
        for typed in ["482913057612", "4829 1305 7612", "4829-1305-7612", " 4829  1305\t7612 "] {
            assert_eq!(read_code(typed).as_deref(), Some("482913057612"), "{typed:?}");
        }
        for typed in ["48291305761", "4829130576123", "4829 1305 761O", "４８２９１３０５７６１２", "", "4829.1305.7612"] {
            assert_eq!(read_code(typed), None, "{typed:?}");
        }
    }

    #[test]
    fn hashes_are_lowercase_hex_sha256() {
        assert!(is_digest("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        assert!(!is_digest(&"A".repeat(64)));
        assert!(!is_digest(&"a".repeat(63)));
    }
}
