//! Signing in with the Athion password, and confirming it's the person with it (docs/ARCHITECTURE.md,
//! "Authentication"). The app derives everything from the password itself (Argon2id, then HKDF):
//! this server sees only the authKey Athion checks, the salt and Argon2id parameters it is derived
//! with, and the account's DM vault, which Athion keeps for the app and neither server can open.
//! Each route checks what it is given, then relays it to Athion's `/api/auth/flux/*`, server to
//! server, with this server's app secret, as setup codes do: 503 without the secret, 502 when Athion
//! can't be reached or doesn't take the secret. Nothing here ever forwards a field it wasn't built
//! to: a request's body is made anew from the fields checked.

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
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{provision, setup_code, sso};
use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::reauth::Binding;
use crate::AppState;

/// Prelogins (each asks Athion for an account's salt) one address may ask for a minute.
pub const PRELOGINS_PER_MINUTE: usize = 20;
/// Sign-ins one address may try in SIGN_IN_WINDOW, and tries at one login (an email or a
/// username, however it is written). Each try counts against both, as at Athion, so neither gets
/// around the other.
pub const SIGN_INS_PER_ADDRESS: usize = 10;
pub const SIGN_INS_PER_LOGIN: usize = 10;
pub const SIGN_IN_WINDOW: Duration = Duration::from_secs(15 * 60);
const MINUTE: Duration = Duration::from_secs(60);
/// Vault statuses one session may ask for a minute. The app asks on every start, every reconnect
/// and every ten minutes: a few a minute at most.
pub const VAULT_STATUSES_PER_MINUTE: usize = 30;

/// The Argon2id parameters (m in KiB, t, p) every client keeps to, lowest and highest: lower ones
/// would make the authKey cheap to guess from, higher ones are a denial of service.
const KDF_FLOOR: [u64; 3] = [65_536, 3, 1];
const KDF_CEILING: [u64; 3] = [1_048_576, 10, 4];
/// The longest login: an email is at most 320 characters.
const MAX_LOGIN_CHARS: usize = 320;

/// A request's fields, any of the routes'. Each is taken as whatever JSON came, and checked by the
/// route that reads it: one missing or of the wrong kind is refused (400) as a malformed one is.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Fields {
    login: Value,
    auth_key: Value,
    old_auth_key: Value,
    salt: Value,
    kdf: Value,
    dm_vault: Value,
    epoch: Value,
    binding: Value,
    password_token: Value,
}

/// Whether `value` is `len` characters of base64url, unpadded.
fn base64url(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// An authKey: 32 bytes, base64url.
fn is_auth_key(value: &str) -> bool {
    base64url(value, 43)
}

/// A salt: 16 bytes, base64url.
fn is_salt(value: &str) -> bool {
    base64url(value, 22)
}

/// A DM vault as the app seals it: `v1.`, the 12-byte IV, `.`, and the 48 bytes AES-GCM makes of
/// the 32-byte vault key, each base64url.
fn is_dm_vault(value: &str) -> bool {
    value
        .strip_prefix("v1.")
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(iv, sealed)| base64url(iv, 16) && base64url(sealed, 64))
}

/// A login as Athion takes it: trimmed, 1 to MAX_LOGIN_CHARS characters.
fn is_login(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= MAX_LOGIN_CHARS
}

/// The Argon2id parameters in `value`, if they are exactly `{alg: "argon2id", m, t, p}` with
/// whole numbers within the floor and ceiling; as they go on, made anew.
fn kdf(value: &Value) -> Option<Value> {
    let fields = value.as_object().filter(|o| o.len() == 4 && o.get("alg") == Some(&json!("argon2id")))?;
    let mut numbers = [0u64; 3];
    for (i, name) in ["m", "t", "p"].into_iter().enumerate() {
        let n = fields.get(name)?.as_u64()?;
        if !(KDF_FLOOR[i]..=KDF_CEILING[i]).contains(&n) {
            return None;
        }
        numbers[i] = n;
    }
    let [m, t, p] = numbers;
    Some(json!({ "alg": "argon2id", "m": m, "t": t, "p": p }))
}

fn invalid_request() -> AppError {
    AppError::bad_request("Invalid request")
}

/// The text in `value` if it is a string `valid` takes; else 400.
fn required(value: &Value, valid: fn(&str) -> bool) -> AppResult<&str> {
    value.as_str().filter(|s| valid(s)).ok_or_else(invalid_request)
}

fn kdf_of(value: &Value) -> AppResult<Value> {
    kdf(value).ok_or_else(invalid_request)
}

fn busy() -> AppError {
    AppError::refused(StatusCode::TOO_MANY_REQUESTS, "busy", "Too many tries. Try again later.")
}

fn unavailable() -> AppError {
    AppError::new(StatusCode::BAD_GATEWAY, "Athion can't be reached. Try again in a minute.")
}

fn invalid_response(route: &str) -> AppError {
    tracing::error!("Athion's answer to password {route} isn't as agreed");
    AppError::new(StatusCode::BAD_GATEWAY, "Invalid response from Athion")
}

/// What the person is told when Athion turns `route` down, by its status and reason.
fn refused_by_athion(route: &str, status: StatusCode, reason: &str) -> AppError {
    let refused = AppError::refused;
    match (status, reason) {
        (StatusCode::UNAUTHORIZED, _) if route == "login" => {
            refused(status, "invalid", "Wrong email, username or password")
        }
        (StatusCode::UNAUTHORIZED, _) => refused(status, "invalid", "Wrong password"),
        (StatusCode::TOO_MANY_REQUESTS, _) => busy(),
        (StatusCode::CONFLICT, "upgrade") => refused(
            status,
            "upgrade",
            "Sign in once on athion.me to upgrade your account, then sign in here",
        ),
        (StatusCode::CONFLICT, "epoch") => refused(
            status,
            "epoch",
            "Your Athion password was reset meanwhile. Sign in again.",
        ),
        (StatusCode::CONFLICT, "exists") => refused(
            status,
            "exists",
            "Another of your computers set up your messages' keys meanwhile",
        ),
        (StatusCode::CONFLICT, "has_password") => refused(
            status,
            "has_password",
            "You already chose an Athion password. Use that one.",
        ),
        (StatusCode::GONE, _) => refused(
            status,
            "invalid",
            "This computer can't choose your Athion password any more. Choose it on athion.me.",
        ),
        (StatusCode::NOT_FOUND, "unknown") => refused(status, "unknown", "Athion doesn't know this account"),
        (StatusCode::BAD_REQUEST, _) => AppError::bad_request("Athion didn't take that"),
        _ => {
            tracing::error!("Athion password {route} returned {status} ({reason:?})");
            unavailable()
        }
    }
}

/// How long an Athion answer may take before the person is told it can't be reached.
const ATHION_TIMEOUT: Duration = Duration::from_secs(20);

/// Asks Athion's `/api/auth/flux/{route}` with `body` and this server's app secret: its answer,
/// or what to tell the person when it turns the request down. A 401 with reason `invalid` is a
/// wrong password; any other 401 is Athion refusing this server's secret. The person's address
/// goes along as `clientAddress`, so Athion's per-address limits count people, not this server.
async fn ask_athion(state: &AppState, route: &str, mut body: Value, address: &str) -> AppResult<Value> {
    if !address.is_empty() && address != "unknown" {
        body["clientAddress"] = json!(address.chars().take(64).collect::<String>());
    }
    let Some(secret) = state.config.athion_app_secret.as_deref() else {
        return Err(AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "This Flux server can't check Athion passwords yet. Ask whoever runs it.",
        ));
    };
    let response = state
        .http
        .post(format!("{}/api/auth/flux/{route}", state.config.athion_url))
        .bearer_auth(secret)
        .timeout(ATHION_TIMEOUT)
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            tracing::error!("Athion password {route} failed: {e}");
            unavailable()
        })?;
    let status = response.status();
    let answer: Value = response.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(answer);
    }
    let reason = answer["reason"].as_str().unwrap_or_default();
    if status == StatusCode::UNAUTHORIZED && reason != "invalid" {
        tracing::error!("Athion refused this server's app secret (ATHION_APP_SECRET) for password {route}");
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "Athion doesn't accept this Flux server yet, so it can't check your password. Ask whoever runs it.",
        ));
    }
    Err(refused_by_athion(route, status, reason))
}

/// The DM vault in Athion's answer, `{dmVault, epoch}`: none (null) or one as the app seals them,
/// and the count of resets by email.
fn vault_in(route: &str, answer: &Value) -> AppResult<Value> {
    let vault = &answer["vault"];
    let dm_vault = match &vault["dmVault"] {
        Value::Null => Value::Null,
        Value::String(sealed) if is_dm_vault(sealed) => json!(sealed),
        _ => return Err(invalid_response(route)),
    };
    let epoch = vault["epoch"].as_u64().ok_or_else(|| invalid_response(route))?;
    Ok(json!({ "dmVault": dm_vault, "epoch": epoch }))
}

/// The email the user's Athion account has: the one they sign in with (provision::sign_in).
async fn email_of(state: &AppState, user_id: &str) -> AppResult<String> {
    let email: String = sqlx::query_scalar(r#"SELECT email FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_one(&state.db)
        .await?;
    Ok(email.trim().to_lowercase())
}

/// Every check of the password from a signed-in session counts as a confirmation, within the
/// same budgets as ever (sso::approval_start_allowed: per computer, with a few a minute no other
/// session can use up), whether Athion then takes it or not; 429 past them.
async fn may_confirm(state: &AppState, user_id: &str, session: &str) -> AppResult<()> {
    if sso::approval_start_allowed(state, user_id, session).await? {
        Ok(())
    } else {
        Err(busy())
    }
}

/// POST /api/auth/password/prelogin {login}
///
/// The salt and Argon2id parameters the app derives the password's keys with, `{salt, kdf}`, as
/// Athion gives them (and only within the floor and ceiling: else 502). Athion answers for a login
/// it doesn't know as well, so this says nothing of who has an account. PRELOGINS_PER_MINUTE per
/// address (429).
pub async fn prelogin(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    if !state.limits.allow(&format!("password-prelogin:{address}"), PRELOGINS_PER_MINUTE, MINUTE) {
        return Err(busy());
    }
    let login = body.login.as_str().map(str::trim).filter(|l| is_login(l)).ok_or_else(invalid_request)?;
    let answer = ask_athion(&state, "prelogin", json!({ "login": login }), &address).await?;
    let salt = answer["salt"].as_str().filter(|s| is_salt(s)).ok_or_else(|| invalid_response("prelogin"))?;
    let kdf = kdf(&answer["kdf"]).ok_or_else(|| invalid_response("prelogin"))?;
    Ok(Json(json!({ "salt": salt, "kdf": kdf })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AthionMember {
    email: String,
    display_name: String,
}

/// POST /api/auth/password/login {login, authKey}
///
/// Signs in with the Athion password: once Athion takes the authKey for the login (an email or a
/// username), signs in the account it names exactly as Athion sign-in and setup codes do
/// (provision::sign_in), and answers `{user, token, vault: {dmVault, epoch}}` with the session
/// cookie. 401 `invalid` for a wrong login or password, 409 `upgrade` for an account that has to
/// sign in on athion.me once first, 429 `busy` past SIGN_INS_PER_ADDRESS or SIGN_INS_PER_LOGIN in
/// SIGN_IN_WINDOW (counted before anything is checked) or past Athion's own limits.
pub async fn login(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    let login = body.login.as_str().map(str::trim).unwrap_or_default();
    let by_address = format!("password-login:address:{address}");
    let by_login = format!("password-login:login:{}", STANDARD.encode(Sha256::digest(login.to_lowercase().as_bytes())));
    let limits = &state.limits;
    if limits.reached(&by_address, SIGN_INS_PER_ADDRESS, SIGN_IN_WINDOW)
        || limits.reached(&by_login, SIGN_INS_PER_LOGIN, SIGN_IN_WINDOW)
    {
        return Err(busy());
    }
    limits.count(&by_address, SIGN_IN_WINDOW);
    limits.count(&by_login, SIGN_IN_WINDOW);

    if !is_login(login) {
        return Err(invalid_request());
    }
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let answer = ask_athion(&state, "login", json!({ "login": login, "authKey": auth_key }), &address).await?;
    let member = serde_json::from_value::<AthionMember>(answer["member"].clone())
        .ok()
        .filter(|m| !m.email.trim().is_empty())
        .ok_or_else(|| invalid_response("login"))?;
    let vault = vault_in("login", &answer)?;

    let session = provision::sign_in(&state, &member.email, &member.display_name).await?;
    let cookie = auth::session_cookie(&session.token)?;
    let reply = json!({ "user": session.user, "token": session.token, "vault": vault });
    Ok(([(SET_COOKIE, cookie)], Json(reply)).into_response())
}

/// POST /api/auth/password/confirm {authKey, binding?}
///
/// Confirms it's the person, with their Athion password, on a computer already signed in: Athion
/// checks the authKey for the session user's account (by its email) and gives its DM vault,
/// `{vault: {dmVault, epoch}}`. With `binding` (crate::reauth::Binding: the key change about to be
/// made), the answer also carries a grant for exactly that change by this session (`grant`), which
/// the key backup routes take in `x-flux-reauth`. 400 for a binding that isn't one, 401 `invalid`
/// for the wrong password, 429 `busy` past the budgets (may_confirm) or Athion's limits.
pub async fn confirm(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let binding = match body.binding {
        Value::Null => None,
        value => Some(
            serde_json::from_value::<Binding>(value)
                .ok()
                .filter(Binding::is_valid)
                .ok_or_else(|| AppError::bad_request("Invalid key change"))?,
        ),
    };
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    let answer = ask_athion(&state, "confirm", json!({ "email": email, "authKey": auth_key }), &address).await?;
    let mut reply = json!({ "vault": vault_in("confirm", &answer)? });
    if let Some(binding) = binding {
        reply["grant"] = json!(state.reauth.issue(&user.id, session, binding, state.config.reauth_window));
    }
    Ok(Json(reply))
}

/// POST /api/auth/password/vault {authKey, dmVault, epoch}
///
/// Keeps the account's first DM vault at Athion, which sets one only where there is none:
/// `{epoch}`. 409 `exists` when another computer kept one first (the app then gets that one with
/// `confirm`), 409 `epoch` when the password was reset by email since `epoch`, 401 `invalid` for
/// the wrong password, 429 `busy` as `confirm`.
pub async fn vault(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = required(&body.dm_vault, is_dm_vault)?;
    let epoch = body.epoch.as_u64().ok_or_else(invalid_request)?;
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    let answer = ask_athion(
        &state,
        "vault",
        json!({ "email": email, "authKey": auth_key, "dmVault": dm_vault, "epoch": epoch }),
        &address,
    )
    .await?;
    let epoch = answer["epoch"].as_u64().ok_or_else(|| invalid_response("vault"))?;
    state.vault_statuses.forget(&user.id);
    Ok(Json(json!({ "epoch": epoch })))
}

/// POST /api/auth/password/change {oldAuthKey, salt, kdf, authKey, dmVault}
///
/// Changes the Athion password: the old one's authKey, the new one's salt, parameters and authKey,
/// and the DM vault sealed anew with it (null only for an account that has none: Athion refuses it
/// otherwise, 400). `{}`; 401 `invalid` for the wrong old password, 429 `busy` as `confirm`.
pub async fn change(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    let session = auth::session_token(&headers).unwrap_or_default();
    let old_auth_key = required(&body.old_auth_key, is_auth_key)?;
    let salt = required(&body.salt, is_salt)?;
    let kdf = kdf_of(&body.kdf)?;
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = match &body.dm_vault {
        Value::Null => Value::Null,
        sealed => json!(required(sealed, is_dm_vault)?),
    };
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    ask_athion(
        &state,
        "password",
        json!({
            "email": email, "oldAuthKey": old_auth_key, "salt": salt, "kdf": kdf,
            "authKey": auth_key, "dmVault": dm_vault,
        }),
        &address,
    )
    .await?;
    state.vault_statuses.forget(&user.id);
    Ok(Json(json!({})))
}

/// POST /api/auth/password/first {passwordToken, salt, kdf, authKey}
///
/// Chooses the first Athion password of a member who joined with a setup code: the password
/// token's hash (the one the code's redemption registered, as /setup-code/password checks), and
/// the new password's salt, parameters and authKey, for the session's own account (its email:
/// Athion takes the token only for that account). `{}`; 410 `invalid` once the token no longer
/// works, 409 `has_password` if the member already chose one; the session's password-token asks
/// count (setup_code::may_ask, 429 `busy`).
pub async fn first(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    if !setup_code::may_ask(&state, auth::session_token(&headers).unwrap_or_default()) {
        return Err(busy());
    }
    let password_token = required(&body.password_token, setup_code::is_digest)?;
    let salt = required(&body.salt, is_salt)?;
    let kdf = kdf_of(&body.kdf)?;
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let email = email_of(&state, &user.id).await?;
    ask_athion(
        &state,
        "first-password",
        json!({ "email": email, "passwordToken": password_token, "salt": salt, "kdf": kdf, "authKey": auth_key }),
        &address,
    )
    .await?;
    Ok(Json(json!({})))
}

/// Athion's latest answer about each user's DM vault, and when it came: `{epoch, vault}`, or None
/// for an account Athion doesn't know. In memory; a restart drops it.
#[derive(Default)]
pub struct VaultStatuses(Mutex<HashMap<String, (Instant, Option<Value>)>>);

impl VaultStatuses {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (Instant, Option<Value>)>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The answer kept for `user_id`, if it came within `fresh`.
    fn kept(&self, user_id: &str, fresh: Duration) -> Option<Option<Value>> {
        self.lock()
            .get(user_id)
            .filter(|(at, _)| at.elapsed() < fresh)
            .map(|(_, status)| status.clone())
    }

    /// Keeps `status` for `user_id`, and drops the answers older than `fresh`.
    fn keep(&self, user_id: &str, status: Option<Value>, fresh: Duration) {
        let mut statuses = self.lock();
        statuses.retain(|_, (at, _)| at.elapsed() < fresh);
        statuses.insert(user_id.to_string(), (Instant::now(), status));
    }

    /// Drops what was kept for `user_id`: its vault changed through this server.
    fn forget(&self, user_id: &str) {
        self.lock().remove(user_id);
    }
}

fn unknown_account() -> AppError {
    AppError::refused(StatusCode::NOT_FOUND, "unknown", "Athion doesn't know this account")
}

/// GET /api/auth/password/vault-status
///
/// The session's own account's DM vault as Athion has it: `{epoch, vault}`, the count of its
/// password's resets by email and whether it holds a vault. The app compares the epoch with the
/// one it saw when the password was last entered on that computer: a higher one means a reset
/// replaced the vault, so it asks for the new password before a reinstall can lose the keys. It
/// asks on every start, every reconnect and every ten minutes, so Athion's answer is kept per
/// user for `vault_status_fresh` (30 seconds; forgotten when the vault changes through this
/// server), and a session may ask VAULT_STATUSES_PER_MINUTE (429 `busy`). Not a check of the
/// password: the confirmation budgets don't count it. 404 `unknown` when Athion doesn't know the
/// account's email; 502 for an answer that isn't a whole epoch and a yes or no.
pub async fn vault_status(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    let address = crate::limits::client_address(&headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies);
    let session = auth::session_token(&headers).unwrap_or_default();
    let asks = format!("vault-status:{}", STANDARD.encode(Sha256::digest(session.as_bytes())));
    if !state.limits.allow(&asks, VAULT_STATUSES_PER_MINUTE, MINUTE) {
        return Err(busy());
    }
    let fresh = state.config.vault_status_fresh;
    if let Some(kept) = state.vault_statuses.kept(&user.id, fresh) {
        return kept.map(Json).ok_or_else(unknown_account);
    }
    let email = email_of(&state, &user.id).await?;
    let answer = match ask_athion(&state, "vault-status", json!({ "email": email }), &address).await {
        Ok(answer) => answer,
        Err(AppError::Refused(StatusCode::NOT_FOUND, "unknown", _)) => {
            state.vault_statuses.keep(&user.id, None, fresh);
            return Err(unknown_account());
        }
        Err(refused) => return Err(refused),
    };
    let (Some(epoch), Some(vault)) = (answer["epoch"].as_u64(), answer["vault"].as_bool()) else {
        return Err(invalid_response("vault-status"));
    };
    let status = json!({ "epoch": epoch, "vault": vault });
    state.vault_statuses.keep(&user.id, Some(status.clone()), fresh);
    Ok(Json(status))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_salts_and_vaults_are_their_lengths_of_base64url() {
        assert!(is_auth_key(&format!("{}-_", "aZ09".repeat(10) + "x")));
        assert!(!is_auth_key(&"A".repeat(42)) && !is_auth_key(&"A".repeat(44)));
        assert!(!is_auth_key(&format!("{}=", "A".repeat(42))) && !is_auth_key(&format!("{}+", "A".repeat(42))));
        assert!(is_salt(&"s".repeat(22)) && !is_salt(&"s".repeat(21)) && !is_salt(&format!("{}/", "s".repeat(21))));
        let vault = format!("v1.{}.{}", "i".repeat(16), "c".repeat(64));
        assert!(is_dm_vault(&vault));
        for not in [
            format!("v2.{}.{}", "i".repeat(16), "c".repeat(64)),
            format!("v1.{}.{}", "i".repeat(15), "c".repeat(64)),
            format!("v1.{}.{}", "i".repeat(16), "c".repeat(63)),
            format!("v1.{}.{}.", "i".repeat(16), "c".repeat(64)),
            format!("v1.{}{}", "i".repeat(16), "c".repeat(64)),
            format!("v1.{}.{}=", "i".repeat(16), "c".repeat(63)),
            String::new(),
        ] {
            assert!(!is_dm_vault(&not), "{not}");
        }
    }

    #[test]
    fn argon2_parameters_are_kept_within_the_floor_and_ceiling() {
        let issued = json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1 });
        assert_eq!(kdf(&issued), Some(issued.clone()));
        assert!(kdf(&json!({ "alg": "argon2id", "m": 65_536, "t": 3, "p": 1 })).is_some());
        assert!(kdf(&json!({ "alg": "argon2id", "m": 1_048_576, "t": 10, "p": 4 })).is_some());
        for weak_or_huge in [
            json!({ "alg": "argon2id", "m": 65_535, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 2, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 0 }),
            json!({ "alg": "argon2id", "m": 1_048_577, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 11, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 5 }),
            json!({ "alg": "argon2i", "m": 131_072, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072.5, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": "131072", "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1, "v": 19 }),
            json!(null),
        ] {
            assert_eq!(kdf(&weak_or_huge), None, "{weak_or_huge}");
        }
    }

    #[test]
    fn a_login_is_one_to_320_characters() {
        assert!(is_login("a") && is_login(&"é".repeat(320)));
        assert!(!is_login("") && !is_login(&"a".repeat(321)));
    }
}
