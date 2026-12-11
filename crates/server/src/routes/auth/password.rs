//! Signing in with the Athion password, and confirming it's the person with it (docs/ARCHITECTURE.md,
//! "Authentication"). The app derives everything from the password itself (Argon2id, then HKDF):
//! this server sees only the key Athion checks for Flux (`authKey`, the fluxKey), the salt and
//! Argon2id parameters it is derived with, and the account's DM vault, which Athion keeps for the
//! app and neither server can open. Nothing from it opens athion.me: a password set through Flux
//! sets only Flux's verifier there (a body with athion.me's `webKeyHash` is refused). Each route
//! checks what it is given, then relays it to Athion's `/api/auth/flux/*`, server to server, with
//! this server's app secret, as setup codes do: 503 without the secret, 502 when Athion can't be
//! reached or doesn't take the secret. Nothing here ever forwards a field it wasn't built to: a
//! request's body is made anew from the fields checked. Each check of a key from a session names
//! the session to Athion (named_session: `session`, the SHA-256 of its token; `proven` once it
//! proved the password; `sealed` and `device` for one of the account's computers), which gives the
//! sessions that hold the password or the keys failure budgets of their own.
//!
//! A session proved the password (`session.password_proven`, prove) when it was made by signing
//! in with it, chose the first one, or Athion took a key from it; sessions from Athion's page or a
//! setup code start without.
//!
//! The one exception to "this server never sees the password": an account from before Athion
//! stopped receiving passwords (a bcrypt hash at Athion, which answers 409 `upgrade`) moves over as
//! its member signs in, with the same password (`upgrade`, `confirm_upgrade`). The app then sends
//! the password itself once, with keys it derived from it, and this server relays it to Athion's
//! `/api/auth/flux/upgrade` over TLS to be checked against the bcrypt hash, as every sign-in to
//! Athion sent it before the upgrade. It is never stored or logged here, and goes nowhere else;
//! once the account has moved over, nothing sends it again.
//!
//! The vault's epoch counts the times Athion dropped it (a password change, a reset by email).
//! This server keeps the newest it learned for each account (`user.vault_epoch`, take_epoch):
//! when it goes up, every session of the user ends but the one that just proved the new password.

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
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
use crate::limits::address_bucket;
use crate::reauth::Binding;
use crate::AppState;

/// Prelogins (each asks Athion for an account's salt) one address may ask for a minute.
pub const PRELOGINS_PER_MINUTE: usize = 20;
/// Sign-ins one address may try in SIGN_IN_WINDOW, every try counted.
pub const SIGN_INS_PER_ADDRESS: usize = 10;
/// Wrong passwords at one login (an email or a username, however it is written) in SIGN_IN_WINDOW,
/// counted only once the address's limit let the try through and only when Athion says the
/// password is wrong. They never refuse a sign-in by themselves: while there are this many, an
/// address that already gave a wrong one for the login in the window is held off before Athion is
/// asked, and any other address is still asked, so a correct password always gets through within
/// its address's limit and nobody can lock a member out with guesses.
pub const WRONG_PASSWORDS_PER_LOGIN: usize = 10;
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
/// The longest password an account from before sends for its upgrade, as Athion takes them.
const MAX_PASSWORD_CHARS: usize = 1024;

/// A request's fields, any of the routes'. Each is taken as whatever JSON came, and checked by the
/// route that reads it: one missing or of the wrong kind is refused (400) as a malformed one is.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Fields {
    login: Value,
    auth_key: Value,
    old_auth_key: Value,
    web_key_hash: Value,
    salt: Value,
    kdf: Value,
    dm_vault: Value,
    current: Value,
    epoch: Value,
    binding: Value,
    password_token: Value,
    /// The password itself, only from an account from before, once (`upgrade`, upgrade_ask).
    password: Value,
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

/// A login as every client and Athion compare them: trimmed of what JavaScript's `trim` strips
/// (Unicode White_Space but U+0085, and U+FEFF), then lowercased. Nothing else.
fn normalize_login(login: &str) -> String {
    login
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
        .to_lowercase()
}

/// A login as Athion takes it (normalized): 1 to MAX_LOGIN_CHARS characters.
fn is_login(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= MAX_LOGIN_CHARS
}

/// A password as typed (never trimmed): 1 to MAX_PASSWORD_CHARS characters.
fn is_password(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= MAX_PASSWORD_CHARS
}

/// What Athion knows a Flux session by: base64url (unpadded) of the SHA-256 of its token.
fn session_id(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

/// `ask`, a key check from `session` of `user_id`, with the session named for Athion: its id;
/// `proven: true` when the session proved the password (prove); and `sealed: true` with `device`
/// (base64url of the SHA-256 of its id) when the session's computer is one the latest key backup
/// version seals the backup key for (keys::sealed_device). Athion gives such sessions failure
/// budgets of their own (a sealed computer's by its device, however many sessions it has), which
/// guesses from other sessions can't use up; any other session counts in the account's shared one.
async fn named_session(state: &AppState, user_id: &str, session: &str, mut ask: Value) -> AppResult<Value> {
    ask["session"] = json!(session_id(session));
    let proven: Option<bool> = sqlx::query_scalar(r#"SELECT password_proven != 0 FROM "session" WHERE token = ?"#)
        .bind(session)
        .fetch_optional(&state.db)
        .await?;
    if proven == Some(true) {
        ask["proven"] = json!(true);
    }
    if let Some(device) = crate::routes::keys::sealed_device(&state.db, user_id, session).await? {
        ask["sealed"] = json!(true);
        ask["device"] = json!(URL_SAFE_NO_PAD.encode(Sha256::digest(device.as_bytes())));
    }
    Ok(ask)
}

/// Marks the session `token` as having proved the password: it was made by signing in with it or
/// choosing the first one, or Athion just took a key from it. Kept on the session row, so a
/// restart doesn't forget it.
async fn prove(state: &AppState, token: &str) -> AppResult<()> {
    sqlx::query(r#"UPDATE "session" SET password_proven = 1 WHERE token = ?"#)
        .bind(token)
        .execute(&state.db)
        .await?;
    Ok(())
}

/// A password set through Flux sets only Flux's verifier at Athion: a body that names athion.me's
/// (`webKeyHash`) is refused, as Athion refuses it. (An account from before moving over, `upgrade`,
/// sends it: that request carries the password itself, which athion.me's own sign-in takes.)
fn no_web_key(body: &Fields) -> AppResult<()> {
    if body.web_key_hash.is_null() {
        Ok(())
    } else {
        Err(AppError::bad_request("A password set in Flux can't set athion.me's sign-in"))
    }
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
        (StatusCode::UNAUTHORIZED, _) if route == "login" || route == "upgrade" => {
            refused(status, "invalid", "Wrong email, username or password")
        }
        (StatusCode::UNAUTHORIZED, _) => refused(status, "invalid", "Wrong password"),
        (StatusCode::TOO_MANY_REQUESTS, _) => busy(),
        // The app moves the account over with the same password (`upgrade`, `confirm_upgrade`);
        // apps from before 0.8.5 show their own text for it.
        (StatusCode::CONFLICT, "upgrade") => refused(
            status,
            "upgrade",
            "This account moves to Athion's new sign-in with its password",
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
        (StatusCode::BAD_REQUEST, _) => AppError::bad_request("Athion didn't take that"),
        _ => {
            tracing::error!("Athion password {route} returned {status} ({reason:?})");
            unavailable()
        }
    }
}

/// How long an Athion answer may take before the person is told it can't be reached.
const ATHION_TIMEOUT: Duration = Duration::from_secs(20);

/// Asks Athion's `/api/auth/flux/{route}` with `body` and this server's app secret: the status and
/// body it answered, unless it couldn't be asked or refused this server (a 401 without reason
/// `invalid`: a 401 with it is a wrong password). The person's address goes along as
/// `clientAddress`, so Athion's per-address limits count people, not this server.
async fn athion_answer(state: &AppState, route: &str, mut body: Value, address: &str) -> AppResult<(StatusCode, Value)> {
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
    if status == StatusCode::UNAUTHORIZED && answer["reason"] != "invalid" {
        tracing::error!("Athion refused this server's app secret (ATHION_APP_SECRET) for password {route}");
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "Athion doesn't accept this Flux server yet, so it can't check your password. Ask whoever runs it.",
        ));
    }
    Ok((status, answer))
}

/// athion_answer, with a refusal as what to tell the person.
async fn ask_athion(state: &AppState, route: &str, body: Value, address: &str) -> AppResult<Value> {
    let (status, answer) = athion_answer(state, route, body, address).await?;
    if status.is_success() {
        return Ok(answer);
    }
    Err(refused_by_athion(route, status, answer["reason"].as_str().unwrap_or_default()))
}

/// The DM vault in Athion's answer, `{dmVault, epoch}`: none (null) or one as the app seals them,
/// and the vault's epoch.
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

/// The email the user's Athion account has: the one they sign in with (provision::account).
pub(super) async fn email_of(state: &AppState, user_id: &str) -> AppResult<String> {
    let email: String = sqlx::query_scalar(r#"SELECT email FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_one(&state.db)
        .await?;
    Ok(email.trim().to_lowercase())
}

/// Takes in `epoch`, an epoch Athion just named for `user_id`'s account. If it is newer than the
/// newest this server knew, it is kept, and every session of the user ends (deleted, connections
/// closed) but `keep`, the one that just proved the password at that epoch, if any. The compare
/// and the raise are one write (`WHERE vault_epoch < ?`), so of two requests learning the same
/// epoch at once only one ends sessions; an older or equal epoch changes nothing, so a stale answer
/// never lowers it. Whether it went up, and the newest epoch known now.
pub(super) async fn take_epoch(state: &AppState, user_id: &str, epoch: u64, keep: Option<&str>) -> AppResult<(bool, u64)> {
    let epoch = i64::try_from(epoch).unwrap_or(i64::MAX);
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let raised = sqlx::query(r#"UPDATE "user" SET vault_epoch = ? WHERE id = ? AND vault_epoch < ?"#)
        .bind(epoch)
        .bind(user_id)
        .bind(epoch)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        == 1;
    let ended = if raised {
        crate::routes::keys::sign_out_others(&mut tx, user_id, keep.unwrap_or_default()).await?
    } else {
        Vec::new()
    };
    let known: i64 = sqlx::query_scalar(r#"SELECT vault_epoch FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    if raised {
        tracing::info!("The DM vault epoch of {user_id} went up to {known}: {} sessions ended", ended.len());
        state.gateway.close_sessions(&ended).await;
        state.vault_statuses.forget(user_id);
    }
    Ok((raised, u64::try_from(known).unwrap_or(0)))
}

/// Before a sign-in that doesn't use the password (Athion's page, a setup code): asks Athion which
/// epoch the account's vault is at and takes it in, ending the sessions from before a change, so
/// the session about to start isn't ended later for a change that came before it. If Athion can't
/// tell (out of reach, no app secret, an answer not as agreed), the sign-in goes on.
pub(super) async fn epoch_before_sign_in(state: &AppState, user_id: &str, email: &str, address: &str) -> AppResult<()> {
    let answer = ask_athion(state, "vault-status", json!({ "email": email }), address).await;
    match answer.map(|a| a["epoch"].as_u64()) {
        Ok(Some(epoch)) => {
            take_epoch(state, user_id, epoch, None).await?;
        }
        Ok(None) => tracing::warn!("Athion's vault status before a sign-in had no epoch; signing in all the same"),
        Err(e) => tracing::warn!("Athion's vault status before a sign-in failed ({e:?}); signing in all the same"),
    }
    Ok(())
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

fn address_of(state: &AppState, headers: &HeaderMap, peer: Option<Extension<ConnectInfo<SocketAddr>>>) -> String {
    crate::limits::client_address(headers, peer.map(|Extension(ConnectInfo(a))| a), &state.config.trusted_proxies)
}

/// POST /api/auth/password/prelogin {login}
///
/// The salt and Argon2id parameters the app derives the password's keys with, `{salt, kdf}`, as
/// Athion gives them (and only within the floor and ceiling: else 502), for the login normalized
/// (normalize_login). Athion answers for a login it doesn't know as well, so this says nothing of
/// who has an account. PRELOGINS_PER_MINUTE per address (an IPv6 one by its /64; 429).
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

/// A sign-in's limits (`login`, and `upgrade`, which counts in the same buckets): every try from
/// the address, and the login's wrong passwords.
struct SignInLimits {
    by_address: String,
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
            by_address: format!("password-login:address:{}", address_bucket(address)),
            by_login: format!("password-login:login:{login_key}"),
            by_login_here: format!("password-login:wrong-from:{login_key}:{}", address_bucket(address)),
        };
        let limits = &state.limits;
        if limits.reached(&this.by_address, SIGN_INS_PER_ADDRESS, SIGN_IN_WINDOW) {
            return Err(busy());
        }
        limits.count(&this.by_address, SIGN_IN_WINDOW);
        if limits.reached(&this.by_login, WRONG_PASSWORDS_PER_LOGIN, SIGN_IN_WINDOW)
            && limits.reached(&this.by_login_here, 1, SIGN_IN_WINDOW)
        {
            return Err(busy());
        }
        Ok(this)
    }

    /// Athion's answer to the try, with a wrong password counted against the login (and the login
    /// from this address).
    fn answered(&self, state: &AppState, answer: AppResult<Value>) -> AppResult<Value> {
        if let Err(AppError::Refused(StatusCode::UNAUTHORIZED, "invalid", _)) = &answer {
            state.limits.count(&self.by_login, SIGN_IN_WINDOW);
            state.limits.count(&self.by_login_here, SIGN_IN_WINDOW);
        }
        answer
    }
}

/// Signs in the member Athion's `route` answer names, `{member, vault}`, as Athion sign-in and
/// setup codes do (provision): the vault's epoch is taken in first (a newer one ends every other
/// session of the user), then the new session starts, proven (prove). `{user, token, vault}` with
/// the session cookie.
async fn sign_in_member(state: &AppState, route: &str, answer: &Value) -> AppResult<Response> {
    let member = serde_json::from_value::<AthionMember>(answer["member"].clone())
        .ok()
        .filter(|m| !m.email.trim().is_empty())
        .ok_or_else(|| invalid_response(route))?;
    let vault = vault_in(route, answer)?;

    let signing_in = provision::account(state, &member.email, &member.display_name).await?;
    take_epoch(state, &signing_in.user.id, vault["epoch"].as_u64().unwrap_or_default(), None).await?;
    let session = provision::start_session(state, signing_in).await?;
    prove(state, &session.token).await?;
    let cookie = auth::session_cookie(&session.token)?;
    let reply = json!({ "user": session.user, "token": session.token, "vault": vault });
    Ok(([(axum::http::header::SET_COOKIE, cookie)], Json(reply)).into_response())
}

/// POST /api/auth/password/login {login, authKey}
///
/// Signs in with the Athion password: once Athion takes the authKey for the login (an email or a
/// username, normalized), signs in the account it names (sign_in_member), answering `{user, token,
/// vault: {dmVault, epoch}}` with the session cookie. 401 `invalid` for a wrong login or password,
/// 409 `upgrade` for an account from before (the app then moves it over: `upgrade`), 429 `busy`
/// past the sign-in limits (SignInLimits) or Athion's own.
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
    let asked = ask_athion(&state, "login", json!({ "login": login, "authKey": auth_key }), &address).await;
    let answer = limits.answered(&state, asked)?;
    sign_in_member(&state, "login", &answer).await
}

/// What an account from before sends to move over (`upgrade`, `confirm_upgrade`), checked and made
/// anew: the password as typed, and the salt, Argon2id parameters, authKey (its fluxKey) and
/// webKeyHash (the SHA-256 of its webKey) the app derived from that same password. 400 otherwise.
fn upgrade_ask(body: &Fields) -> AppResult<Value> {
    let password = required(&body.password, is_password)?;
    let salt = required(&body.salt, is_salt)?;
    let kdf = kdf_of(&body.kdf)?;
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let web_key_hash = required(&body.web_key_hash, is_auth_key)?;
    Ok(json!({ "password": password, "salt": salt, "kdf": kdf, "authKey": auth_key, "webKeyHash": web_key_hash }))
}

/// POST /api/auth/password/upgrade {login, password, salt, kdf, authKey, webKeyHash}
///
/// Signs in an account from before (`login` answered 409 `upgrade`) with the password it has, and
/// moves it to the new sign-in on the way: Athion checks the password against its bcrypt hash and
/// keeps verifiers of the keys the app derived from it (upgrade_ask), athion.me's too, so the same
/// password signs in everywhere from then on. The password is relayed once, never stored or logged
/// (this module's docs). Then signs the member in as `login` does (sign_in_member): `{user, token,
/// vault}` and the cookie; the epoch Athion moved on ends the account's sessions from before. 401
/// `invalid` for a wrong login or password (and for an account that has moved over already), 400,
/// 429 `busy`, all as `login` (SignInLimits: the same buckets).
pub async fn upgrade(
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
    let mut ask = upgrade_ask(&body)?;
    ask["login"] = json!(login);
    let asked = ask_athion(&state, "upgrade", ask, &address).await;
    let answer = limits.answered(&state, asked)?;
    sign_in_member(&state, "upgrade", &answer).await
}

/// POST /api/auth/password/confirm-upgrade {password, salt, kdf, authKey, webKeyHash}
///
/// `upgrade` for a computer already signed in to an account from before (a session from before
/// the password moved to Athion's new scheme, whose `confirm` answered 409 `upgrade`): the
/// session's own account (by its email, naming the session as `confirm` does) moves over with the
/// password it has. `{vault: {dmVault, epoch}}`; the session is proven, and the epoch Athion moved
/// on ends the account's other sessions. The app then goes on with the keys it derived. 401
/// `invalid` for the wrong password, 400, 429 `busy`, all as `confirm` (may_confirm).
pub async fn confirm_upgrade(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    let mut ask = upgrade_ask(&body)?;
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    ask["email"] = json!(email);
    let ask = named_session(&state, &user.id, session, ask).await?;
    let answer = ask_athion(&state, "upgrade", ask, &address).await?;
    let named = answer["member"]["email"].as_str().map(normalize_login);
    if named.as_deref() != Some(email.as_str()) {
        return Err(invalid_response("upgrade"));
    }
    let vault = vault_in("upgrade", &answer)?;
    prove(&state, session).await?;
    take_epoch(&state, &user.id, vault["epoch"].as_u64().unwrap_or_default(), Some(session)).await?;
    state.vault_statuses.forget(&user.id);
    Ok(Json(json!({ "vault": vault })))
}

/// POST /api/auth/password/confirm {authKey, binding?}
///
/// Confirms it's the person, with their Athion password, on a computer already signed in: Athion
/// checks the authKey for the session user's account (by its email, naming the session) and gives
/// its DM vault, `{vault: {dmVault, epoch}}`; the session is proven from then on, and the epoch is
/// taken in (a newer one ends the user's other sessions). With `binding` (crate::reauth::Binding: the key change about to be made), the
/// answer also carries a grant for exactly that change by this session (`grant`), which the key
/// backup routes take in `x-flux-reauth`. 400 for a binding that isn't one, 401 `invalid` for the
/// wrong password, 429 `busy` past the budgets (may_confirm) or Athion's limits.
pub async fn confirm(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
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
    let ask = named_session(&state, &user.id, session, json!({ "email": email, "authKey": auth_key })).await?;
    let answer = ask_athion(&state, "confirm", ask, &address).await?;
    let vault = vault_in("confirm", &answer)?;
    prove(&state, session).await?;
    take_epoch(&state, &user.id, vault["epoch"].as_u64().unwrap_or_default(), Some(session)).await?;
    let mut reply = json!({ "vault": vault });
    if let Some(binding) = binding {
        reply["grant"] = json!(state.reauth.issue(&user.id, session, binding, state.config.reauth_window));
    }
    Ok(Json(reply))
}

/// Athion's answer to a vault write (`vault`, `vault-replace`) by `session`, which proved the
/// password: `{epoch}`, or a 409 that names the epoch the vault is at (`exists`, `epoch`,
/// `changed`), passed on with it: Athion took the key either way, so the session is proven, the
/// epoch is taken in, keeping the caller's session, and the vault's kept status is forgotten. Any other refusal is told as ask_athion tells it; an
/// answer without a whole epoch is 502.
async fn vault_written(
    state: &AppState,
    route: &str,
    user_id: &str,
    session: &str,
    (status, answer): (StatusCode, Value),
) -> AppResult<Response> {
    let reason = answer["reason"].as_str().unwrap_or_default();
    let names_epoch = status == StatusCode::CONFLICT && matches!(reason, "exists" | "epoch" | "changed");
    if !status.is_success() && !names_epoch {
        return Err(refused_by_athion(route, status, reason));
    }
    let epoch = answer["epoch"].as_u64().ok_or_else(|| invalid_response(route))?;
    prove(state, session).await?;
    take_epoch(state, user_id, epoch, Some(session)).await?;
    state.vault_statuses.forget(user_id);
    if status.is_success() {
        return Ok(Json(json!({ "epoch": epoch })).into_response());
    }
    let message = match reason {
        "exists" => "Another of your computers set up your messages' keys meanwhile",
        "epoch" => "Your Athion password changed meanwhile. Sign in again.",
        _ => "Your messages' keys changed meanwhile on another of your computers",
    };
    Ok((StatusCode::CONFLICT, Json(json!({ "error": message, "reason": reason, "epoch": epoch }))).into_response())
}

/// POST /api/auth/password/vault {authKey, dmVault, epoch}
///
/// Keeps the account's first DM vault at Athion, which sets one only where there is none:
/// `{epoch}`. 409 `exists` when another computer kept one first (the app then gets that one with
/// `confirm`), 409 `epoch` when the vault was dropped since `epoch` (each with the epoch now:
/// vault_written), 401 `invalid` for the wrong password, 429 `busy` as `confirm`.
pub async fn vault(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = required(&body.dm_vault, is_dm_vault)?;
    let epoch = body.epoch.as_u64().ok_or_else(invalid_request)?;
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    let ask = json!({ "email": email, "authKey": auth_key, "dmVault": dm_vault, "epoch": epoch });
    let ask = named_session(&state, &user.id, session, ask).await?;
    let answered = athion_answer(&state, "vault", ask, &address).await?;
    vault_written(&state, "vault", &user.id, session, answered).await
}

/// POST /api/auth/password/vault-replace {authKey, dmVault, current}
///
/// Replaces the account's DM vault with `dmVault` (a key change: removing a computer, starting
/// over), if the vault Athion holds is still `current`: `{epoch}`, which stays as it was. 409
/// `changed`, with the epoch, when it isn't (none included); 401 `invalid` for the wrong password,
/// 409 `upgrade`, 400, 429 `busy` as `confirm`, which it is counted as.
pub async fn vault_replace(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    let auth_key = required(&body.auth_key, is_auth_key)?;
    let dm_vault = required(&body.dm_vault, is_dm_vault)?;
    let current = required(&body.current, is_dm_vault)?;
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    let ask = json!({ "email": email, "authKey": auth_key, "dmVault": dm_vault, "current": current });
    let ask = named_session(&state, &user.id, session, ask).await?;
    let answered = athion_answer(&state, "vault-replace", ask, &address).await?;
    vault_written(&state, "vault-replace", &user.id, session, answered).await
}

/// POST /api/auth/password/change {oldAuthKey, salt, kdf, authKey}
///
/// Changes the Athion password: the old one's authKey, the new one's salt, parameters and authKey.
/// Athion sets only Flux's verifier from it (athion.me's is cleared, and set again from an emailed
/// link at the next sign-in there; a body with `webKeyHash` is 400), drops the vault and raises its
/// epoch: `{epoch}`, the new one. Every other session of the user ends (deleted, connections
/// closed); the caller's stays, proven. 401 `invalid` for the wrong old password, 400, 429 `busy`
/// as `confirm`.
pub async fn change(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    let old_auth_key = required(&body.old_auth_key, is_auth_key)?;
    let salt = required(&body.salt, is_salt)?;
    let kdf = kdf_of(&body.kdf)?;
    let auth_key = required(&body.auth_key, is_auth_key)?;
    no_web_key(&body)?;
    may_confirm(&state, &user.id, session).await?;
    let email = email_of(&state, &user.id).await?;
    let ask = json!({ "email": email, "oldAuthKey": old_auth_key, "salt": salt, "kdf": kdf, "authKey": auth_key });
    let ask = named_session(&state, &user.id, session, ask).await?;
    let answer = ask_athion(&state, "password", ask, &address).await?;
    prove(&state, session).await?;
    // The password changed: whatever the answer says next, the other sessions end.
    let mut conn = state.db.acquire().await?;
    let ended = crate::routes::keys::sign_out_others(&mut conn, &user.id, session).await?;
    drop(conn);
    state.gateway.close_sessions(&ended).await;
    state.vault_statuses.forget(&user.id);
    let epoch = answer["epoch"].as_u64().ok_or_else(|| invalid_response("password"))?;
    take_epoch(&state, &user.id, epoch, Some(session)).await?;
    Ok(Json(json!({ "epoch": epoch })))
}

/// POST /api/auth/password/first {passwordToken, salt, kdf, authKey}
///
/// Chooses the first Athion password of a member who joined with a setup code: the credential
/// (`passwordToken`, hex SHA-256 of the token the app keeps; the code's redemption registered the
/// SHA-256 of it, the commitment), and the new password's salt, parameters and authKey, for the
/// session's own account (its email: Athion takes the credential only for that account, once). It
/// sets only Flux's verifier, as `change` does (a body with `webKeyHash` is 400). `{}`, and the
/// session is proven; 410 `invalid` once it no longer works, 409 `has_password` if the member
/// already chose one; the session's password-token asks count (setup_code::may_ask, 429 `busy`).
pub async fn first(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    if !setup_code::may_ask(&state, session) {
        return Err(busy());
    }
    let password_token = required(&body.password_token, setup_code::is_digest)?;
    let salt = required(&body.salt, is_salt)?;
    let kdf = kdf_of(&body.kdf)?;
    let auth_key = required(&body.auth_key, is_auth_key)?;
    no_web_key(&body)?;
    let email = email_of(&state, &user.id).await?;
    let ask = json!({ "email": email, "passwordToken": password_token, "salt": salt, "kdf": kdf, "authKey": auth_key });
    ask_athion(&state, "first-password", ask, &address).await?;
    prove(&state, session).await?;
    // The account has a password now: the vault status kept says otherwise.
    state.vault_statuses.forget(&user.id);
    Ok(Json(json!({})))
}

/// Athion's latest answer about each user's DM vault, `{epoch, vault}`, and when it came. In
/// memory; a restart drops it.
#[derive(Default)]
pub struct VaultStatuses(Mutex<HashMap<String, (Instant, Value)>>);

impl VaultStatuses {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (Instant, Value)>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The answer kept for `user_id`, if it came within `fresh`.
    fn kept(&self, user_id: &str, fresh: Duration) -> Option<Value> {
        self.lock()
            .get(user_id)
            .filter(|(at, _)| at.elapsed() < fresh)
            .map(|(_, status)| status.clone())
    }

    /// Keeps `status` for `user_id`, and drops the answers older than `fresh`.
    fn keep(&self, user_id: &str, status: Value, fresh: Duration) {
        let mut statuses = self.lock();
        statuses.retain(|_, (at, _)| at.elapsed() < fresh);
        statuses.insert(user_id.to_string(), (Instant::now(), status));
    }

    /// Drops what was kept for `user_id`: its vault changed, or its epoch went up.
    fn forget(&self, user_id: &str) {
        self.lock().remove(user_id);
    }
}

/// GET /api/auth/password/vault-status
///
/// The session's own account's DM vault as Athion has it: `{epoch, vault}`, the times the vault
/// was dropped (a password change, a reset by email) and whether it holds one. It is not a proof
/// of the password: when its epoch is newer than the newest this server knew, it is taken in and
/// every session of the user ends, the caller's too, which is answered 401 `password_changed`
/// (the app signs out, and asks for the password at the next sign-in). It is asked on every start,
/// every reconnect and every ten minutes, so Athion's answer is kept per user for
/// `vault_status_fresh` (30 seconds; forgotten when the vault changes or the epoch goes up), but
/// one older than the epoch known here is asked again, and the answer never names an older epoch
/// than that. A session may ask VAULT_STATUSES_PER_MINUTE (429 `busy`). Not a check of the
/// password: the confirmation budgets don't count it. An account Athion doesn't know is
/// `{epoch: 0, vault: false}`; 502 for an answer that isn't a whole epoch and a yes or no. When
/// Athion says the account has no password at all (`noPassword`: a member who joined with a setup
/// code and hasn't chosen one), the answer says so too, `noPassword: true`, so an app that holds no
/// password token asks for a setup code to choose one with (setup_code::claim); otherwise it has
/// no `noPassword`.
pub async fn vault_status(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    user: AuthUser,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    let address = address_of(&state, &headers, peer);
    let session = auth::session_token(&headers).unwrap_or_default();
    let asks = format!("vault-status:{}", STANDARD.encode(Sha256::digest(session.as_bytes())));
    if !state.limits.allow(&asks, VAULT_STATUSES_PER_MINUTE, MINUTE) {
        return Err(busy());
    }
    let known: i64 = sqlx::query_scalar(r#"SELECT vault_epoch FROM "user" WHERE id = ?"#)
        .bind(&user.id)
        .fetch_one(&state.db)
        .await?;
    let fresh = state.config.vault_status_fresh;
    let kept = state
        .vault_statuses
        .kept(&user.id, fresh)
        .filter(|status| status["epoch"].as_i64().is_some_and(|epoch| epoch >= known));
    let status = match kept {
        Some(status) => status,
        None => {
            let email = email_of(&state, &user.id).await?;
            let answer = ask_athion(&state, "vault-status", json!({ "email": email }), &address).await?;
            let (Some(epoch), Some(vault)) = (answer["epoch"].as_u64(), answer["vault"].as_bool()) else {
                return Err(invalid_response("vault-status"));
            };
            let status = json!({ "epoch": epoch, "vault": vault, "noPassword": answer["noPassword"] == true });
            state.vault_statuses.keep(&user.id, status.clone(), fresh);
            status
        }
    };
    let (raised, epoch) = take_epoch(&state, &user.id, status["epoch"].as_u64().unwrap_or_default(), None).await?;
    if raised {
        return Err(AppError::refused(
            StatusCode::UNAUTHORIZED,
            "password_changed",
            "Your Athion password changed. Sign in again.",
        ));
    }
    let mut reply = json!({ "epoch": epoch, "vault": status["vault"] });
    if status["noPassword"] == true {
        reply["noPassword"] = json!(true);
    }
    Ok(Json(reply))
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
    fn a_login_is_trimmed_as_javascript_trims_and_lowercased() {
        assert_eq!(normalize_login("\u{FEFF}\u{3000} Alice@Example.COM\t\u{2028}\u{FEFF}"), "alice@example.com");
        // U+0085 isn't trimmed (JavaScript's trim keeps it); nothing inside is touched.
        assert_eq!(normalize_login("\u{85}Bob\u{85}"), "\u{85}bob\u{85}");
        assert_eq!(normalize_login("  Mary Ann "), "mary ann");
        assert_eq!(normalize_login("\u{3000}\u{FEFF}"), "");
    }

    #[test]
    fn a_session_is_named_by_its_tokens_sha256_in_base64url() {
        let id = session_id("token");
        assert_eq!(id.len(), 43);
        assert_eq!(id, "PEaenWxYddN6Q_NT1PiOYfz4EsZu7jRXRlpAsNpBU-A");
    }

    #[test]
    fn a_login_is_one_to_320_characters() {
        assert!(is_login("a") && is_login(&"é".repeat(320)));
        assert!(!is_login("") && !is_login(&"a".repeat(321)));
    }

    #[test]
    fn a_password_is_one_to_1024_characters_as_typed() {
        assert!(is_password(" ") && is_password(" spaces kept ") && is_password(&"é".repeat(1024)));
        assert!(!is_password("") && !is_password(&"a".repeat(1025)));
    }
}
