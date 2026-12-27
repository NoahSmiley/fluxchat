//! Signing in with the password, and confirming it's the person with it (docs/ARCHITECTURE.md,
//! "Authentication"). The app derives everything from the password itself (Argon2id, then HKDF):
//! this server sees only a key for signing in (`authKey`), the salt and Argon2id parameters it is
//! derived with, and the account's DM vault, which it keeps for the app and can't open
//! (crate::accounts). It never sees a password, and refuses nothing for being a weak one: the app
//! checks that where one is chosen (src/lib/password/rules.ts).
//!
//! A session proved the password (`session.password_proven`, prove) when it was made by signing in
//! with it or by choosing it, or confirmed with it since.
//!
//! A new password (`change`, or one set with a reset code: super::codes) drops the vault, moves its
//! epoch on, and ends the account's other sessions.

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use super::{provision, SessionResponse};
use crate::account_codes;
use crate::accounts::{self, Kdf, NewPassword, Vault, VaultWrite};
use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::limits::address_bucket;
use crate::reauth::Binding;
use crate::AppState;

/// Prelogins one address may ask for a minute.
pub const PRELOGINS_PER_MINUTE: usize = 20;
/// Sign-ins one address may try in SIGN_IN_WINDOW, every try counted.
pub const SIGN_INS_PER_ADDRESS: usize = 10;
/// Wrong passwords at one login (however it is written) in SIGN_IN_WINDOW, counted only once the
/// address's limit let the try through. They never refuse a sign-in by themselves: while there are
/// this many, an address that already gave a wrong one for the login in the window is held off,
/// and any other address is still let try, so a correct password always gets through within its
/// address's limit and nobody can lock a member out with guesses.
pub const WRONG_PASSWORDS_PER_LOGIN: usize = 10;
pub const SIGN_IN_WINDOW: Duration = Duration::from_secs(15 * 60);
/// Wrong passwords one signed-in session may give in SIGN_IN_WINDOW (`confirm` and the rest).
/// Counted by session, so whoever took one session's token can't hold off the person's computers.
pub const WRONG_PASSWORDS_PER_SESSION: usize = 20;
const MINUTE: Duration = Duration::from_secs(60);
/// Vault statuses one session may ask for a minute. The app asks on every start, every reconnect
/// and every ten minutes: a few a minute at most.
pub const VAULT_STATUSES_PER_MINUTE: usize = 30;

/// The longest login: an address is at most 320 characters.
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
    current: Value,
    epoch: Value,
    binding: Value,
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

/// A login as every client compares them: trimmed of what JavaScript's `trim` strips (Unicode
/// White_Space but U+0085, and U+FEFF), then lowercased. Nothing else.
fn normalize_login(login: &str) -> String {
    login
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
        .to_lowercase()
}

/// A login (normalized): 1 to MAX_LOGIN_CHARS characters.
fn is_login(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= MAX_LOGIN_CHARS
}

fn invalid_request() -> AppError {
    AppError::bad_request("Invalid request")
}

/// The text in `value` if it is a string `valid` takes; else 400.
fn required(value: &Value, valid: fn(&str) -> bool) -> AppResult<&str> {
    value.as_str().filter(|s| valid(s)).ok_or_else(invalid_request)
}

/// A new password as an app sends one: its salt, Argon2id parameters and authKey, or 400.
pub(super) fn new_password(salt: &Value, kdf: &Value, auth_key: &Value) -> AppResult<NewPassword> {
    Ok(NewPassword {
        salt: required(salt, is_salt)?.to_string(),
        kdf: Kdf::read(kdf).ok_or_else(invalid_request)?,
        auth_key: required(auth_key, is_auth_key)?.to_string(),
    })
}

pub(super) fn busy() -> AppError {
    AppError::refused(StatusCode::TOO_MANY_REQUESTS, "busy", "Too many tries. Try again later.")
}

fn wrong_password() -> AppError {
    AppError::refused(StatusCode::UNAUTHORIZED, "invalid", "Wrong password")
}

/// Marks the session `token` as having proved the password: it was made by signing in with it or
/// choosing it, or just confirmed with it. Kept on the session row, so a restart doesn't forget it.
async fn prove(db: impl sqlx::SqliteExecutor<'_>, token: &str) -> AppResult<()> {
    sqlx::query(r#"UPDATE "session" SET password_proven = 1 WHERE token = ?"#)
        .bind(token)
        .execute(db)
        .await?;
    Ok(())
}

/// What a session's token is counted under in the limits, which don't keep the token itself.
fn session_key(session: &str) -> String {
    STANDARD.encode(Sha256::digest(session.as_bytes()))
}

/// Whether `session` of `user_id` may confirm it's the person now, counting it if so; 429
/// otherwise. Each computer (a session that said which computer it is, sealed in the backup or not
/// yet: one locked, setting up or starting over) has a budget of its own; every session that never
/// said (a fresh sign-in, an old app) one of its own and one all of those share; and the user as a
/// whole a ceiling. A computer's first confirmations in a minute never wait on that ceiling: no
/// other session, however many, holds off the person's own computer, as when it removes the stolen
/// one, sets up or starts over. A session that gave WRONG_PASSWORDS_PER_SESSION waits them out.
async fn may_confirm(state: &AppState, user_id: &str, session: &str) -> AppResult<()> {
    let (limits, config) = (&state.limits, &state.config);
    if limits.reached(&wrong_from(session), WRONG_PASSWORDS_PER_SESSION, SIGN_IN_WINDOW) {
        return Err(busy());
    }
    let computer = crate::routes::keys::bound_device(&state.db, user_id, session).await?;
    let own = match &computer {
        Some(device) => format!("approval-start:computer:{user_id}:{device}"),
        None => format!("approval-start:session:{}", session_key(session)),
    };
    let others = computer.is_none().then(|| format!("approval-start:others:{user_id}"));
    let ceiling = format!("approval-start:user:{user_id}");
    let reserved = computer.is_some() && !limits.reached(&own, config.approval_starts_reserved_per_minute, MINUTE);
    if limits.reached(&own, config.approval_starts_per_minute, MINUTE)
        || others.as_deref().is_some_and(|k| limits.reached(k, config.approval_starts_by_others_per_minute, MINUTE))
        || (!reserved && limits.reached(&ceiling, config.approval_starts_per_user_per_minute, MINUTE))
    {
        return Err(busy());
    }
    for key in [Some(own), others, Some(ceiling)].into_iter().flatten() {
        limits.count(&key, MINUTE);
    }
    Ok(())
}

fn wrong_from(session: &str) -> String {
    format!("password-wrong:session:{}", session_key(session))
}

/// 401 for a key that isn't the account's, counted against the session that sent it.
fn wrong_here(state: &AppState, session: &str) -> AppError {
    state.limits.count(&wrong_from(session), SIGN_IN_WINDOW);
    wrong_password()
}

pub(super) fn address_of(state: &AppState, headers: &HeaderMap, peer: Option<Extension<ConnectInfo<SocketAddr>>>) -> String {
    crate::limits::client_address(headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies)
}

/// POST /api/auth/password/prelogin {login}
///
/// The salt and Argon2id parameters the app derives the password's keys with, `{salt, kdf}`, for
/// the login normalized (normalize_login). A login nobody has is answered as well
/// (accounts::prelogin), so this says nothing of who has an account. PRELOGINS_PER_MINUTE per
/// address (an IPv6 one by its /64; 429).
pub async fn prelogin(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
    let bucket = format!("password-prelogin:{}", address_bucket(&address));
    if !state.limits.allow(&bucket, PRELOGINS_PER_MINUTE, MINUTE) {
        return Err(busy());
    }
    let login = body.login.as_str().map(normalize_login).filter(|l| is_login(l)).ok_or_else(invalid_request)?;
    let mut conn = state.db.acquire().await?;
    let (salt, kdf) = accounts::prelogin(&mut conn, &login).await?;
    Ok(Json(json!({ "salt": salt, "kdf": kdf.json() })))
}

/// A sign-in's limits: every try from the address, and the login's wrong passwords.
struct SignInLimits {
    by_login: String,
    by_login_here: String,
}

impl SignInLimits {
    /// Counts a try at `login` (normalized) from `address`: 429 `busy` past SIGN_INS_PER_ADDRESS
    /// (an IPv6 address by its /64; every try counts, before anything is checked), or from an
    /// address that already gave a wrong password for the login while it has
    /// WRONG_PASSWORDS_PER_LOGIN in SIGN_IN_WINDOW.
    fn try_now(state: &AppState, address: &str, login: &str) -> AppResult<Self> {
        let login_key = STANDARD.encode(Sha256::digest(login.as_bytes()));
        let this = Self {
            by_login: format!("password-login:login:{login_key}"),
            by_login_here: format!("password-login:wrong-from:{login_key}:{}", address_bucket(address)),
        };
        let limits = &state.limits;
        if !limits.allow(&format!("password-login:address:{}", address_bucket(address)), SIGN_INS_PER_ADDRESS, SIGN_IN_WINDOW) {
            return Err(busy());
        }
        if limits.reached(&this.by_login, WRONG_PASSWORDS_PER_LOGIN, SIGN_IN_WINDOW)
            && limits.reached(&this.by_login_here, 1, SIGN_IN_WINDOW)
        {
            return Err(busy());
        }
        Ok(this)
    }

    /// Counts a wrong password against the login, and the login from this address.
    fn wrong(&self, state: &AppState) {
        state.limits.count(&self.by_login, SIGN_IN_WINDOW);
        state.limits.count(&self.by_login_here, SIGN_IN_WINDOW);
    }
}

/// Starts a session for `user_id`, who just proved the password, in the transaction (a writing one)
/// that checked or set it: a new password ends every session, so one started with the old password
/// must be there to be ended, or not start.
pub(super) async fn open_session(state: &AppState, tx: &mut SqliteConnection, user_id: &str) -> AppResult<SessionResponse> {
    let session = provision::start_session(state, &mut *tx, user_id).await?;
    prove(tx, &session.token).await?;
    Ok(session)
}

/// The answer to signing in: `{user, token, vault}` with the session cookie.
pub(super) fn signed_in(session: &SessionResponse, vault: &Vault) -> AppResult<Response> {
    let cookie = auth::session_cookie(&session.token)?;
    let reply = json!({ "user": session.user, "token": session.token, "vault": vault.json() });
    Ok(([(axum::http::header::SET_COOKIE, cookie)], Json(reply)).into_response())
}

/// POST /api/auth/password/login {login, authKey}
///
/// Signs in: `{user, token, vault: {dmVault, epoch}}` with the session cookie, if the authKey is
/// the one kept for the login (a username, normalized). 401 `invalid` for a wrong login or
/// password, the same for both; 429 `busy` past the limits (SignInLimits).
pub async fn login(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let address = address_of(&state, &headers, peer);
    let login = body.login.as_str().map(normalize_login).unwrap_or_default();
    let limits = SignInLimits::try_now(&state, &address, &login)?;
    if !is_login(&login) {
        return Err(invalid_request());
    }
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let mut conn = state.db.acquire().await?;
    let user_id = accounts::find_login(&mut conn, &login).await?.unwrap_or_default();
    // Asked for a login nobody has too, so both take as long.
    let vault = accounts::check(&mut conn, &user_id, auth_key).await?;
    drop(conn);
    let wrong = || {
        limits.wrong(&state);
        AppError::refused(StatusCode::UNAUTHORIZED, "invalid", "Wrong username or password")
    };
    if vault.is_none() {
        return Err(wrong());
    }
    // Again as the session starts: the password may have changed since (open_session). Checked
    // before as well so that wrong ones never hold up the database's one writer.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let vault = accounts::check(&mut tx, &user_id, auth_key).await?.ok_or_else(wrong)?;
    let session = open_session(&state, &mut tx, &user_id).await?;
    tx.commit().await?;
    signed_in(&session, &vault)
}

/// POST /api/auth/password/confirm {authKey, binding?}
///
/// Confirms it's the person, with their password, on a computer already signed in: the account's DM
/// vault, `{vault: {dmVault, epoch}}`; the session is proven from then on. With `binding`
/// (crate::reauth::Binding: the key change about to be made), the answer also carries a grant for
/// exactly that change by this session (`grant`), which the key backup routes take in
/// `x-flux-reauth`. 400 for a binding that isn't one, 401 `invalid` for the wrong password, 429
/// `busy` past the budgets (may_confirm).
pub async fn confirm(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let binding = match &body.binding {
        Value::Null => None,
        value => Some(
            Binding::deserialize(value)
                .ok()
                .filter(Binding::is_valid)
                .ok_or_else(|| AppError::bad_request("Invalid key change"))?,
        ),
    };
    may_confirm(&state, &user.id, session).await?;
    let mut conn = state.db.acquire().await?;
    let vault = accounts::check(&mut conn, &user.id, auth_key).await?;
    drop(conn);
    let vault = vault.ok_or_else(|| wrong_here(&state, session))?;
    prove(&state.db, session).await?;
    let mut reply = json!({ "vault": vault.json() });
    if let Some(binding) = binding {
        reply["grant"] = json!(state.reauth.issue(&user.id, session, binding, state.config.reauth_window));
    }
    Ok(Json(reply))
}

/// What a write to the vault came to: `{epoch}`, or a 409 with its reason and the epoch the vault
/// is at now.
fn vault_written(write: VaultWrite) -> Response {
    let (reason, message, epoch) = match write {
        VaultWrite::Kept(epoch) => return Json(json!({ "epoch": epoch })).into_response(),
        VaultWrite::Exists(epoch) => ("exists", "Another of your computers set up your messages' keys meanwhile", epoch),
        VaultWrite::Epoch(epoch) => ("epoch", "Your password changed meanwhile. Sign in again.", epoch),
        VaultWrite::Changed(epoch) => ("changed", "Your messages' keys changed meanwhile on another of your computers", epoch),
    };
    (StatusCode::CONFLICT, Json(json!({ "error": message, "reason": reason, "epoch": epoch }))).into_response()
}

/// POST /api/auth/password/vault {authKey, dmVault, epoch}
///
/// Keeps the account's first DM vault, only where there is none: `{epoch}`. 409 `exists` when
/// another computer kept one first (the app then gets that one with `confirm`), 409 `epoch` when
/// the vault was dropped since `epoch` (each with the epoch now: vault_written), 401 `invalid` for
/// the wrong password, 429 `busy` as `confirm`.
pub async fn vault(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = required(&body.dm_vault, is_dm_vault)?;
    let epoch = body.epoch.as_u64().and_then(|e| i64::try_from(e).ok()).ok_or_else(invalid_request)?;
    may_confirm(&state, &user.id, session).await?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if accounts::check(&mut tx, &user.id, auth_key).await?.is_none() {
        return Err(wrong_here(&state, session));
    }
    let write = accounts::keep_vault(&mut tx, &user.id, dm_vault, epoch).await?;
    tx.commit().await?;
    prove(&state.db, session).await?;
    Ok(vault_written(write))
}

/// POST /api/auth/password/vault-replace {authKey, dmVault, current}
///
/// Replaces the account's DM vault with `dmVault` (a key change: removing a computer, starting
/// over), if the vault kept is still `current`: `{epoch}`, which stays as it was. 409 `changed`,
/// with the epoch, when it isn't (none included); 401 `invalid` for the wrong password, 400, 429
/// `busy` as `confirm`, which it is counted as.
pub async fn vault_replace(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = required(&body.dm_vault, is_dm_vault)?;
    let current = required(&body.current, is_dm_vault)?;
    may_confirm(&state, &user.id, session).await?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if accounts::check(&mut tx, &user.id, auth_key).await?.is_none() {
        return Err(wrong_here(&state, session));
    }
    let write = accounts::replace_vault(&mut tx, &user.id, dm_vault, current).await?;
    tx.commit().await?;
    prove(&state.db, session).await?;
    Ok(vault_written(write))
}

/// POST /api/auth/password/change {oldAuthKey, salt, kdf, authKey}
///
/// Changes the password: the old one's authKey, the new one's salt, parameters and authKey. Drops
/// the vault and raises its epoch: `{epoch}`, the new one. Every other session of the user ends
/// (deleted, connections closed); the caller's stays, proven. 401 `invalid` for the wrong old
/// password, 400, 429 `busy` as `confirm`.
pub async fn change(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let old_auth_key = required(&body.old_auth_key, is_auth_key)?;
    let new = new_password(&body.salt, &body.kdf, &body.auth_key)?;
    may_confirm(&state, &user.id, session).await?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if accounts::check(&mut tx, &user.id, old_auth_key).await?.is_none() {
        return Err(wrong_here(&state, session));
    }
    let (epoch, ended) = accounts::replace_password(&mut tx, &user.id, &new, session).await?;
    // A code an admin made to reset it is no longer needed, and would undo this.
    account_codes::drop_resets(&mut tx, &user.id).await?;
    tx.commit().await?;
    state.gateway.close_sessions(&ended).await;
    prove(&state.db, session).await?;
    tracing::info!("{} changed their password: {} other session(s) ended", user.id, ended.len());
    Ok(Json(json!({ "epoch": epoch })))
}

/// GET /api/auth/password/vault-status
///
/// The session's own account's DM vault: `{epoch, vault}`, the times it was dropped and whether
/// there is one. Not the vault, and no check of the password: the confirmation budgets don't count
/// it. The app asks on every start, every reconnect and every ten minutes, to learn of a password
/// changed or set anew elsewhere (which also ended this session, unless it is the one that did).
/// A session may ask VAULT_STATUSES_PER_MINUTE (429 `busy`).
pub async fn vault_status(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    let session = auth::session_token(&headers).unwrap_or_default();
    if !state.limits.allow(&format!("vault-status:{}", session_key(session)), VAULT_STATUSES_PER_MINUTE, MINUTE) {
        return Err(busy());
    }
    let mut conn = state.db.acquire().await?;
    let vault = accounts::vault(&mut conn, &user.id).await?;
    Ok(Json(json!({ "epoch": vault.epoch, "vault": vault.dm_vault.is_some() })))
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
    fn a_login_is_trimmed_as_javascript_trims_and_lowercased() {
        assert_eq!(normalize_login("\u{FEFF}\u{3000} Alice@Example.COM\t\u{2028}\u{FEFF}"), "alice@example.com");
        // U+0085 isn't trimmed (JavaScript's trim keeps it); nothing inside is touched.
        assert_eq!(normalize_login("\u{85}Bob\u{85}"), "\u{85}bob\u{85}");
        assert_eq!(normalize_login("  Mary Ann "), "mary ann");
        assert_eq!(normalize_login("\u{3000}\u{FEFF}"), "");
    }

    #[test]
    fn a_login_is_one_to_320_characters() {
        assert!(is_login("a") && is_login(&"é".repeat(320)));
        assert!(!is_login("") && !is_login(&"a".repeat(321)));
    }
}
