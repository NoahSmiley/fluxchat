//! Joining with a setup code (docs/ARCHITECTURE.md, "Authentication"). The owner adds a member
//! on Athion and hands them a 12-digit code; typed into Flux, it signs them in, with no browser
//! and no password. This server redeems it with Athion, server to server, with its app secret.
//!
//! The app makes two secrets of its own and sends only their SHA-256 with the code:
//! - the pass, kept here for the session the code starts: it approves setting up the account's
//!   DM keys (`approve`) in place of an Athion approval, so the member is never sent to a browser
//!   for that. It is kept only as a hash, beside a session table that holds tokens as they are, so
//!   a session token taken from here can't use it.
//! - the password token, kept by Athion: it lets the member choose an Athion password later, when
//!   removing a computer or starting over first needs one (docs/E2EE.md, "A fresh sign-in").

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
use crate::reauth::{Action, Binding};
use crate::AppState;

/// Codes one address may try a minute, and an hour, before this server asks Athion. Athion's own
/// limit is 100 failed tries an hour for everyone, which bounds guessing however many addresses
/// try; these keep one address from spending all of it at once.
pub const TRIES_PER_MINUTE: usize = 5;
pub const TRIES_PER_HOUR: usize = 20;

/// Pass approvals (and password-token checks) one session may ask for a minute.
const ASKS_PER_MINUTE: usize = 10;

/// How long a pass approves setting up, from the code.
const PASS_LIFETIME_DAYS: i64 = 30;

const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(3600);

/// The 12 digits of a code as people type it: spaces and dashes don't count; anything else is no code.
pub fn read_code(input: &str) -> Option<String> {
    let digits: String = input.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    (digits.len() == 12 && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

/// A SHA-256 as 64 lowercase hex digits, the form the app sends its secrets' hashes in.
fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256_hex(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether `a` and `b` are equal, in time that doesn't depend on where they differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn session_key(session: &str) -> String {
    STANDARD.encode(Sha256::digest(session.as_bytes()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemRequest {
    code: String,
    /// SHA-256 (hex) of the pass the app keeps.
    pass: String,
    /// SHA-256 (hex) of the password token the app keeps.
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

/// POST /api/auth/setup-code {code, pass, passwordToken}
///
/// Signs in with a setup code: asks Athion to spend it (with this server's app secret), then signs
/// in the account it belongs to exactly as Athion sign-in does, and keeps the pass's hash for the
/// new session. `{user, token, passwordToken}` and the session cookie, as sign-in answers, plus
/// whether Athion kept the password token. Each address gets TRIES_PER_MINUTE and TRIES_PER_HOUR
/// (429); a code Athion turns down is 404 or 410 with what to do; 503 without the app secret; 502
/// if Athion refuses this server or can't be reached.
pub async fn redeem(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<RedeemRequest>,
) -> AppResult<Response> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr), &state.config.trusted_proxies);
    let (minute, hour) = (format!("setup-code:minute:{address}"), format!("setup-code:hour:{address}"));
    if state.limits.reached(&minute, TRIES_PER_MINUTE, MINUTE) || state.limits.reached(&hour, TRIES_PER_HOUR, HOUR) {
        return Err(refused("busy"));
    }
    state.limits.count(&minute, MINUTE);
    state.limits.count(&hour, HOUR);

    let Some(code) = read_code(&body.code) else {
        return Err(refused("invalid"));
    };
    if !is_digest(&body.pass) || !is_digest(&body.password_token) {
        return Err(AppError::bad_request("Invalid request"));
    }
    let Some(secret) = state.config.athion_app_secret.as_deref() else {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "This Flux server can't take codes yet. Sign in with Athion instead.",
        ));
    };

    let response = state
        .http
        .post(format!("{}/api/auth/setup-code/redeem", state.config.athion_url))
        .bearer_auth(secret)
        .json(&json!({ "code": code, "passwordToken": body.password_token }))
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
    let member: AthionMember = response.json().await.map_err(|e| {
        tracing::error!("Parsing Athion's setup code answer: {e}");
        unavailable()
    })?;

    let session = provision::sign_in(&state, &member.email, &member.display_name).await?;
    let now = chrono::Utc::now();
    sqlx::query("DELETE FROM setup_passes WHERE expires_at < ?")
        .bind(now.to_rfc3339())
        .execute(&state.db)
        .await?;
    sqlx::query(
        r#"INSERT INTO setup_passes (session_id, user_id, pass_hash, expires_at)
           SELECT id, userId, ?, ? FROM "session" WHERE token = ?"#,
    )
    .bind(&body.pass)
    .bind((now + chrono::Duration::days(PASS_LIFETIME_DAYS)).to_rfc3339())
    .bind(&session.token)
    .execute(&state.db)
    .await?;

    let cookie = auth::session_cookie(&session.token)?;
    let reply = json!({ "user": session.user, "token": session.token, "passwordToken": member.password_token });
    Ok(([(SET_COOKIE, cookie)], Json(reply)).into_response())
}

#[derive(Deserialize)]
pub struct ApproveRequest {
    #[serde(flatten)]
    binding: Binding,
    /// The pass itself, whose hash the code's redemption kept.
    pass: String,
}

/// POST /api/auth/setup-code/approve {action: "setup", keyId, pass}
///
/// The setup code's approval for setting up the account's DM keys, in place of Athion's: the same
/// grant `sso/reauth` gives (crate::reauth: that change, by this session, once, for a few minutes),
/// if the pass is the one this session's code kept and is under PASS_LIFETIME_DAYS old, the change
/// is setting up, and the account has no key backup yet. It approves nothing else: removing a
/// computer and starting over still need Athion. 403 for a pass that isn't this session's (or
/// none); 409, and the pass is gone, once the account is set up; 400 for another change.
pub async fn approve(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<ApproveRequest>,
) -> AppResult<Json<Value>> {
    let session = auth::session_token(&headers).unwrap_or_default();
    if !state.limits.allow(&format!("setup-pass:{}", session_key(session)), ASKS_PER_MINUTE, MINUTE) {
        return Err(refused("busy"));
    }
    if body.binding.action != Action::Setup || !body.binding.is_valid() {
        return Err(AppError::bad_request("A setup code approves setting up, and nothing else"));
    }
    let kept: Option<(String, String)> = sqlx::query_as(
        r#"SELECT p.pass_hash, p.expires_at FROM setup_passes p JOIN "session" s ON s.id = p.session_id
           WHERE s.token = ? AND p.user_id = ?"#,
    )
    .bind(session)
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await?;
    let live = kept.is_some_and(|(hash, expires)| {
        same(&hash, &sha256_hex(&body.pass))
            && chrono::DateTime::parse_from_rfc3339(&expires).is_ok_and(|at| at > chrono::Utc::now())
    });
    if !live {
        return Err(AppError::forbidden("That code's approval isn't for this sign-in"));
    }
    let set_up: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM dm_key_backups WHERE user_id = ?)")
        .bind(&user.id)
        .fetch_one(&state.db)
        .await?;
    if set_up {
        sqlx::query("DELETE FROM setup_passes WHERE user_id = ?").bind(&user.id).execute(&state.db).await?;
        return Err(AppError::new(StatusCode::CONFLICT, "Your encryption is already set up"));
    }
    let grant = state.reauth.issue(&user.id, session, body.binding, state.config.reauth_window);
    Ok(Json(json!({ "status": "complete", "grant": grant })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordTokenRequest {
    /// SHA-256 (hex) of the password token the app keeps.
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
    let session = auth::session_token(&headers).unwrap_or_default();
    if !state.limits.allow(&format!("setup-pass:{}", session_key(session)), ASKS_PER_MINUTE, MINUTE) {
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
        assert!(is_digest(&sha256_hex("pass")));
        assert_eq!(sha256_hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(!is_digest(&"A".repeat(64)));
        assert!(!is_digest(&"a".repeat(63)));
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "ab"));
    }
}
