//! DM keys (docs/E2EE.md, "Direct messages"). The server keeps the DM public keys each user has
//! had, each account's key ring sealed with a backup key it never sees, when each of the
//! account's computers last started and which session is which computer, and conversation keys
//! people re-share. Private keys, backup keys and the keys that seal them never reach it.
//!
//! What one account can store is capped: 256 keys in its history, eight backup versions (plus
//! each computer's newest), sixteen key shares per DM and sender.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::reauth::{self, Action, Binding};
use crate::routes::dms::dm_participants;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// A public key is base64 of a P-256 JWK, about 200 characters.
const MAX_PUBLIC_KEY_LEN: usize = 1024;
/// A sealed key ring: every key the account has had, its contacts and computers. A ring with
/// hundreds of keys is tens of KB.
const MAX_BACKUP_LEN: usize = 1 << 20;
const MAX_SEALED_KEY_LEN: usize = 1024;
const MAX_DEVICES: usize = 64;
const MAX_PAST_KEYS: usize = 256;
/// A computer's id: 12 random bytes in base64url, as both apps make it (src/lib/dm-keys/local.ts
/// newDevice, FluxDM Local.swift).
const DEVICE_ID_LEN: usize = 16;
const MAX_SHARE_LEN: usize = 64 * 1024;
/// An ECDSA P-256 signature is 64 bytes, 88 characters of base64.
const MAX_SIGNATURE_LEN: usize = 256;
/// Keys kept in a user's history (the most recently seen; the current one always). Every
/// partner's app tries them on a message no other key opens.
const MAX_HISTORY_KEYS: i64 = 256;
/// Backup versions kept: the newest ones (and each computer's newest, prune_versions).
const KEPT_VERSIONS: i64 = 8;
/// Earlier sealed keys whose newest version is kept besides: none. In 0.7 a recovery key sealed
/// the backup key, and an older recovery key still opened an older sealed key's versions, so the
/// newest of each of eight was kept. Now a key from the account's vault (which the Athion
/// password opens) seals it, and the 0.7 recovery key's versions go with the rest.
const KEPT_EARLIER_SEALS: i64 = 0;
/// Key shares kept per DM and sender, the newest.
const KEPT_SHARES: i64 = 16;
/// New computer ids a day that the latest key backup version doesn't seal (touch_device), claimed
/// by the user's sessions that never proved the password, all together; and as many again for
/// each session that did (routes::auth::password marks them), which the shared ones can't use up.
/// Enough for someone setting up all their computers in a day (a Mac, a PC, a laptop, a new one,
/// and more), few enough that a stolen session can't mint them without end. Guesses at the
/// password are limited at Athion; this only stops the minting. One the user has, or one sealed in
/// the latest, always works. (A session is one computer, so a proven one in practice claims one.)
const NEW_DEVICES_PER_DAY: i64 = 10;

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Whether `wire` is a public key as the apps send it: base64 of a JWK for a point on P-256.
fn valid_public_key(wire: &str) -> bool {
    public_point(wire).is_some()
}

/// The point (uncompressed SEC1) of a public key as the apps send it: base64 of a JWK for a
/// point on P-256.
fn public_point(wire: &str) -> Option<[u8; 65]> {
    let json = STANDARD.decode(wire).ok()?;
    let jwk = serde_json::from_slice::<Value>(&json).ok()?;
    if jwk["kty"] != "EC" || jwk["crv"] != "P-256" {
        return None;
    }
    let coordinate = |name: &str| {
        jwk[name]
            .as_str()
            .and_then(|c| URL_SAFE_NO_PAD.decode(c).ok())
            .filter(|c| c.len() == 32)
    };
    let (Some(x), Some(y)) = (coordinate("x"), coordinate("y")) else {
        return None;
    };
    let mut point = [4u8; 65];
    point[1..33].copy_from_slice(&x);
    point[33..].copy_from_slice(&y);
    p256::PublicKey::from_sec1_bytes(&point).ok()?;
    Some(point)
}

/// A public key's id, as the apps make it: base64url (no padding) of SHA-256 over the point's
/// coordinates. Empty if it isn't a key.
pub(crate) fn key_id(wire: &str) -> String {
    public_point(wire).map_or_else(String::new, |p| URL_SAFE_NO_PAD.encode(Sha256::digest(&p[1..])))
}

/// What a computer signs to say a session is it: the account, the computer and the session (the
/// SHA-256 of its token, which the app knows and the server can work out). As JSON, compact.
fn session_statement(user_id: &str, device_id: &str, token: &str) -> String {
    let session = STANDARD.encode(Sha256::digest(token.as_bytes()));
    json!(["flux-dm-session-v1", user_id, device_id, session]).to_string()
}

/// Whether `proof` (base64 of r || s) is `signing_key`'s ECDSA P-256 SHA-256 signature over
/// `statement`, as WebCrypto makes them.
fn signed_by(signing_key: &str, statement: &str, proof: &str) -> bool {
    let Some(key) = public_point(signing_key).and_then(|p| VerifyingKey::from_sec1_bytes(&p).ok()) else {
        return false;
    };
    let Some(signature) = STANDARD.decode(proof).ok().and_then(|b| Signature::from_slice(&b).ok()) else {
        return false;
    };
    key.verify(statement.as_bytes(), &signature).is_ok()
}

fn check_public_key(key: &str) -> AppResult<()> {
    if key.is_empty() || key.len() > MAX_PUBLIC_KEY_LEN || !valid_public_key(key) {
        return Err(AppError::bad_request("Invalid public key"));
    }
    Ok(())
}

/// Adds `public_key` to the user's key history, or marks it seen again.
async fn record_public_key(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    public_key: &str,
) -> sqlx::Result<()> {
    let now = now();
    sqlx::query(
        "INSERT INTO dm_public_keys (user_id, public_key, first_seen, last_seen) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, public_key) DO UPDATE SET last_seen = excluded.last_seen",
    )
    .bind(user_id)
    .bind(public_key)
    .bind(&now)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(())
}

async fn known_public_key(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    public_key: &str,
) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM dm_public_keys WHERE user_id = ? AND public_key = ?)",
    )
    .bind(user_id)
    .bind(public_key)
    .fetch_one(conn)
    .await
}

/// Keeps the user's history to the most recently seen MAX_HISTORY_KEYS, and the current key.
async fn trim_history(conn: &mut sqlx::SqliteConnection, user_id: &str) -> sqlx::Result<()> {
    sqlx::query(
        r#"DELETE FROM dm_public_keys WHERE user_id = ?1
             AND public_key NOT IN (
               SELECT public_key FROM dm_public_keys WHERE user_id = ?1
               ORDER BY last_seen DESC, first_seen DESC LIMIT ?2)
             AND public_key IS NOT (SELECT public_key FROM "user" WHERE id = ?1)"#,
    )
    .bind(user_id)
    .bind(MAX_HISTORY_KEYS)
    .execute(conn)
    .await?;
    Ok(())
}

async fn has_backup(conn: &mut sqlx::SqliteConnection, user_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM dm_key_backups WHERE user_id = ?)")
        .bind(user_id)
        .fetch_one(conn)
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPublicKeyRequest {
    public_key: String,
}

/// PUT /api/users/me/public-key. Apps before 0.7 upload their install's key on every start.
/// While the account has no key backup, the key goes into the history and becomes the current
/// key, as in 0.6. Once it has one, the backup alone sets the keys: this answers 409 (0.6 apps
/// only log that) and records nothing, so neither an old app nor a stolen session token can
/// put a key into the history the person's contacts read with.
pub async fn set_public_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<SetPublicKeyRequest>,
) -> AppResult<StatusCode> {
    check_public_key(&body.public_key)?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if has_backup(&mut tx, &user.id).await? {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "This account's DM key comes from its key backup",
        ));
    }
    record_public_key(&mut tx, &user.id, &body.public_key).await?;
    let previous = replace_current_key(&mut tx, &user.id, &body.public_key).await?;
    trim_history(&mut tx, &user.id).await?;
    tx.commit().await?;
    if previous.as_deref() != Some(body.public_key.as_str()) {
        announce_soon(&state, &user.id);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Makes `public_key` the user's current key; returns the one it replaced.
async fn replace_current_key(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    public_key: &str,
) -> sqlx::Result<Option<String>> {
    let previous: Option<String> =
        sqlx::query_scalar(r#"SELECT public_key FROM "user" WHERE id = ?"#)
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?;
    sqlx::query(r#"UPDATE "user" SET public_key = ? WHERE id = ?"#)
        .bind(public_key)
        .bind(user_id)
        .execute(conn)
        .await?;
    Ok(previous)
}

/// `dm_key_changed` to everyone the user has a DM with: they fetch the user's keys again.
async fn announce_key_change(state: &AppState, user_id: &str) -> sqlx::Result<()> {
    let partners = dm_partners(&state.db, user_id).await?;
    let event = ServerEvent::DmKeyChanged {
        user_id: user_id.to_string(),
    };
    state.gateway.send_to_users(&partners, &event, None).await;
    Ok(())
}

/// When each user's key change was last announced, and whether one is waiting.
#[derive(Default)]
pub struct Announcements(Mutex<HashMap<String, (Instant, bool)>>);

/// Announces a 0.6 upload's key change, at most once per `key_announce_every` for each user:
/// 0.6 apps upload on every start, and an account that isn't set up may have several computers
/// taking turns. A change inside that time is announced once, at its end.
fn announce_soon(state: &Arc<AppState>, user_id: &str) {
    let every = state.config.key_announce_every;
    let now = Instant::now();
    let wait = {
        let mut last = state
            .key_announcements
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match last.get(user_id).copied() {
            Some((_, true)) => return,
            Some((at, false)) if now.duration_since(at) < every => {
                last.insert(user_id.to_string(), (at, true));
                Some(every - now.duration_since(at))
            }
            _ => {
                last.insert(user_id.to_string(), (now, false));
                None
            }
        }
    };
    let state = Arc::clone(state);
    let user_id = user_id.to_string();
    tokio::spawn(async move {
        if let Some(wait) = wait {
            tokio::time::sleep(wait).await;
            state
                .key_announcements
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(user_id.clone(), (Instant::now(), false));
        }
        if let Err(e) = announce_key_change(&state, &user_id).await {
            tracing::error!("Announcing {user_id}'s DM key change: {e}");
        }
    });
}

/// GET /api/users/{userId}/public-key: the current key only, as 0.6 apps read it.
pub async fn get_public_key(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    Path(user_id): Path<String>,
) -> AppResult<Json<Value>> {
    let public_key: Option<String> =
        sqlx::query_scalar(r#"SELECT public_key FROM "user" WHERE id = ?"#)
            .bind(&user_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("User not found"))?;
    Ok(Json(json!({ "publicKey": public_key })))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct KnownKey {
    public_key: String,
}

/// GET /api/users/{userId}/public-keys: the current key, whether it comes from a key backup
/// (`setUp`: it changes only when the person resets or removes a computer), and the keys the
/// user has had, most recently seen first (when, nobody else needs to know).
pub async fn list_public_keys(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    Path(user_id): Path<String>,
) -> AppResult<Json<Value>> {
    let mut conn = state.db.acquire().await?;
    let current: Option<String> =
        sqlx::query_scalar(r#"SELECT public_key FROM "user" WHERE id = ?"#)
            .bind(&user_id)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or_else(|| AppError::not_found("User not found"))?;
    let keys: Vec<KnownKey> = sqlx::query_as(
        "SELECT public_key FROM dm_public_keys WHERE user_id = ?
         ORDER BY last_seen DESC, first_seen DESC LIMIT ?",
    )
    .bind(&user_id)
    .bind(MAX_HISTORY_KEYS)
    .fetch_all(&mut *conn)
    .await?;
    let set_up = has_backup(&mut conn, &user_id).await?;
    Ok(Json(
        json!({ "current": current, "setUp": set_up, "keys": keys }),
    ))
}

#[derive(Deserialize)]
pub struct BackupQuery {
    version: Option<i64>,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct BackupRow {
    version: i64,
    public_key: String,
    sealed_key: String,
    #[serde(serialize_with = "raw_json")]
    device_keys: String,
    data: String,
    created_at: String,
    writer: Option<String>,
    signature: Option<String>,
}

/// `device_keys` is stored as the JSON object the app sent.
fn raw_json<S: serde::Serializer>(text: &str, s: S) -> Result<S::Ok, S::Error> {
    let value: Value = serde_json::from_str(text).map_err(serde::ser::Error::custom)?;
    value.serialize(s)
}

/// GET /api/users/me/dm-key-backup[?version=n]: the latest version of the caller's own key
/// backup (or version `n`), `{"backup": null}` before there is one. Nobody can read another
/// user's backup.
pub async fn get_backup(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Query(query): Query<BackupQuery>,
) -> AppResult<Json<Value>> {
    const COLUMNS: &str =
        "SELECT version, public_key, sealed_key, device_keys, data, created_at, writer, signature
         FROM dm_key_backups WHERE user_id = ?";
    let backup: Option<BackupRow> = match query.version {
        Some(version) => sqlx::query_as(&format!("{COLUMNS} AND version = ?"))
            .bind(&user.id)
            .bind(version)
            .fetch_optional(&state.db)
            .await?
            .map(Some)
            .ok_or_else(|| AppError::not_found("No such backup version"))?,
        None => {
            sqlx::query_as(&format!("{COLUMNS} ORDER BY version DESC LIMIT 1"))
                .bind(&user.id)
                .fetch_optional(&state.db)
                .await?
        }
    };
    Ok(Json(json!({ "backup": backup })))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct BackupVersion {
    version: i64,
    sealed_key: String,
    created_at: String,
}

/// GET /api/users/me/dm-key-backups: every kept version's sealed backup key, newest first, so
/// an app can tell which version an older recovery key opens.
pub async fn list_backups(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Value>> {
    let versions: Vec<BackupVersion> = sqlx::query_as(
        "SELECT version, sealed_key, created_at FROM dm_key_backups WHERE user_id = ?
         ORDER BY version DESC",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!({ "versions": versions })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutBackupRequest {
    /// The version this one replaces: 0 for the first.
    expected_version: i64,
    public_key: String,
    sealed_key: String,
    device_keys: Map<String, Value>,
    data: String,
    /// The ring's earlier public keys, for the key history.
    #[serde(default)]
    past_public_keys: Vec<String>,
    /// The computer that wrote this version, and its signature over it: the apps check them.
    writer: Option<String>,
    signature: Option<String>,
    /// Computers this version removes: their sessions are signed out.
    #[serde(default)]
    remove_devices: Vec<String>,
    /// Starting over: every other session of the user is signed out.
    #[serde(default)]
    sign_out_others: bool,
    /// SHA-256 (base64) of the key made from this version's backup key, which the next write shows.
    write_verifier: String,
    /// The key made from the latest version's backup key (base64), showing the writer holds it.
    write_proof: Option<String>,
}

/// A 32-byte value in base64, as write keys and their hashes are.
fn valid_32_bytes(value: &str) -> bool {
    value.len() == 44 && STANDARD.decode(value).is_ok_and(|b| b.len() == 32)
}

impl PutBackupRequest {
    fn check(&self) -> AppResult<()> {
        check_public_key(&self.public_key)?;
        for key in &self.past_public_keys {
            check_public_key(key)?;
        }
        let valid = self.expected_version >= 0
            && !self.sealed_key.is_empty()
            && self.sealed_key.len() <= MAX_SEALED_KEY_LEN
            && !self.data.is_empty()
            && self.data.len() <= MAX_BACKUP_LEN
            && self.past_public_keys.len() <= MAX_PAST_KEYS
            && self.device_keys.len() <= MAX_DEVICES
            && self.device_keys.iter().all(|(id, sealed)| {
                valid_device_id(id)
                    && sealed
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= MAX_SEALED_KEY_LEN)
            })
            && self.writer.as_deref().is_none_or(valid_device_id)
            && self
                .signature
                .as_deref()
                .is_none_or(|s| !s.is_empty() && s.len() <= MAX_SIGNATURE_LEN)
            && self.remove_devices.len() <= MAX_DEVICES
            && self.remove_devices.iter().all(|id| valid_device_id(id))
            && valid_32_bytes(&self.write_verifier)
            && self.write_proof.as_deref().is_none_or(valid_32_bytes);
        if valid {
            Ok(())
        } else {
            Err(AppError::bad_request("Invalid key backup"))
        }
    }
}

/// The computer `session` is (it said so, touch_device), if the latest version seals the backup
/// key for it: one of the account's computers now. None for any other session, and before the
/// account set up.
/// The computer `session` of `user_id` said it is (touch_device), if it said: sealed in the latest
/// version or not (a computer locked, setting up or starting over says so too).
pub(crate) async fn bound_device(
    db: &sqlx::SqlitePool,
    user_id: &str,
    session: &str,
) -> sqlx::Result<Option<String>> {
    let device: Option<Option<String>> =
        sqlx::query_scalar(r#"SELECT dm_device_id FROM "session" WHERE token = ? AND userId = ?"#)
            .bind(session)
            .bind(user_id)
            .fetch_optional(db)
            .await?;
    Ok(device.flatten())
}

pub(crate) async fn sealed_device(
    db: &sqlx::SqlitePool,
    user_id: &str,
    session: &str,
) -> sqlx::Result<Option<String>> {
    let latest: Option<String> = sqlx::query_scalar(
        "SELECT device_keys FROM dm_key_backups WHERE user_id = ? ORDER BY version DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    let Some(latest) = latest else {
        return Ok(None);
    };
    let device: Option<String> =
        sqlx::query_scalar(r#"SELECT dm_device_id FROM "session" WHERE token = ?"#)
            .bind(session)
            .fetch_optional(db)
            .await?
            .flatten();
    let sealed: Map<String, Value> = serde_json::from_str(&latest).unwrap_or_default();
    Ok(device.filter(|d| sealed.contains_key(d)))
}

/// Whether `session` may act for `user_id`'s DM keys (share them, send DMs): any session before
/// the account set up; once set up, only one of its computers the latest version seals. Not an
/// old app (0.6), nor a fresh sign-in on a removed computer, which holds the account's old key.
pub(crate) async fn acts_for_keys(db: &sqlx::SqlitePool, user_id: &str, session: &str) -> sqlx::Result<bool> {
    let set_up: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM dm_key_backups WHERE user_id = ?)")
        .bind(user_id)
        .fetch_one(db)
        .await?;
    Ok(!set_up || sealed_device(db, user_id, session).await?.is_some())
}

/// PUT /api/users/me/dm-key-backup: stores the next version of the caller's key backup, if
/// `expectedVersion` is still the latest; otherwise 409 with the latest version, and the app
/// merges and tries again. The backup's key becomes the account's current key. People with DMs
/// with the user hear `dm_key_changed` when the current key changes and on the first backup;
/// the user's own connections hear `dm_key_backup_changed`.
///
/// Once the account is set up (it has a backup), a version that changes its current key
/// (starting over, removing a computer) needs a grant from a fresh confirmation with the Athion
/// password in `x-flux-reauth` (crate::reauth); without one it is refused with 403 `{"reauth": true}`, so
/// a stolen session token alone can't change the key. The first backup needs none: until then
/// the key is 0.6's, which any of the person's installs may replace, and setting up may keep
/// another of their computers' keys. Likewise only the first backup and approved changes add
/// keys to the history; other versions only mark keys already there as seen.
///
/// Once set up, a version may seal the backup key for a computer the latest version doesn't
/// only if it is the computer writing it, and may leave out one the latest seals it for only if
/// it is an approved key change (a removal, starting over); else 400.
///
/// An approved version may name computers it removes (`removeDevices`): their sessions are
/// signed out and their connections closed, and no session can be that computer again. One that
/// starts over may sign out every other session of the user (`signOutOthers`): they belong to
/// the lost computers, or to apps that never joined the account's keys (0.6 installs).
///
/// Limits: only versions the server takes count against the account (30 a minute), and an
/// approved key change neither counts nor waits. Refused writes count against their session
/// only: past 20 a minute it is held off (429) until the minute is over, unless it carries a
/// live approval. So a stolen session can't spend what the person's own computers need, nor
/// hold off the removal that signs it out.
pub async fn put_backup(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<PutBackupRequest>,
) -> AppResult<Response> {
    let session = auth::session_token(&headers).unwrap_or_default();
    let grant = headers
        .get(reauth::HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let refusals = format!("backup-refused:{}", STANDARD.encode(Sha256::digest(session.as_bytes())));
    let limit = state.config.dm_backup_refusals_per_minute;
    if state.limits.reached(&refusals, limit, MINUTE) && !state.reauth.holds(grant, &user.id, session) {
        return Err(too_often());
    }
    let result = write_backup(&state, &user, session, grant, body).await;
    let status = match &result {
        Ok(response) => response.status(),
        Err(AppError::Client(status, _) | AppError::Refused(status, ..) | AppError::Status(status)) => *status,
        Err(AppError::Internal(_)) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    if status.is_client_error() && status != StatusCode::TOO_MANY_REQUESTS {
        state.limits.count(&refusals, MINUTE);
    }
    result
}

const MINUTE: Duration = Duration::from_secs(60);

fn too_often() -> AppError {
    AppError::new(
        StatusCode::TOO_MANY_REQUESTS,
        "Your key backup changed too often. Try again in a minute.",
    )
}

/// put_backup, once the session may try.
async fn write_backup(
    state: &AppState,
    user: &AuthUser,
    session: &str,
    grant: &str,
    body: PutBackupRequest,
) -> AppResult<Response> {
    body.check()?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let latest: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(version), 0) FROM dm_key_backups WHERE user_id = ?")
            .bind(&user.id)
            .fetch_one(&mut *tx)
            .await?;
    if latest != body.expected_version {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({ "error": "The key backup changed meanwhile", "version": latest })),
        )
            .into_response());
    }
    let current: Option<String> =
        sqlx::query_scalar(r#"SELECT public_key FROM "user" WHERE id = ?"#)
            .bind(&user.id)
            .fetch_one(&mut *tx)
            .await?;
    // Setting up fixes the key contacts will warn about, so it needs the approval too: else a
    // stolen session could set an account up with a key of its own.
    let setting_up = latest == 0;
    let changes_key = setting_up
        || current
            .as_deref()
            .is_some_and(|key| key != body.public_key);
    // Once set up, only one of the account's computers writes, as itself: its session is that
    // computer (touch_device, proven with its signing key) and the version says so.
    if latest > 0 {
        let bound: Option<String> = sqlx::query_scalar(r#"SELECT dm_device_id FROM "session" WHERE token = ?"#)
            .bind(session)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
        if bound.is_none() || bound != body.writer {
            return Err(AppError::forbidden("Only one of your computers can change your key backup"));
        }
    }
    // A computer removed from the account never gets the backup key again.
    let removed: Vec<String> =
        sqlx::query_scalar("SELECT device_id FROM dm_removed_devices WHERE user_id = ?")
            .bind(&user.id)
            .fetch_all(&mut *tx)
            .await?;
    if body.device_keys.keys().any(|id| removed.contains(id)) {
        return Err(AppError::bad_request("A removed computer can't come back into your key backup"));
    }
    // The computers the latest version seals the backup key for.
    let previous: Map<String, Value> = if latest > 0 {
        let sealed: String = sqlx::query_scalar(
            "SELECT device_keys FROM dm_key_backups WHERE user_id = ? AND version = ?",
        )
        .bind(&user.id)
        .bind(latest)
        .fetch_one(&mut *tx)
        .await?;
        serde_json::from_str(&sealed).unwrap_or_default()
    } else {
        Map::new()
    };
    // Used up here, under the grant's lock, so one approval can't allow two changes; and only
    // for the change it was asked for: this removal, this start over or this rotation (a new key
    // and no computer removed), to this key.
    let wanted = Binding {
        action: if setting_up {
            Action::Setup
        } else if body.sign_out_others {
            Action::StartOver
        } else if !body.remove_devices.is_empty() {
            Action::Remove
        } else {
            Action::Rotate
        },
        device_id: (!setting_up && !body.sign_out_others && body.remove_devices.len() == 1)
            .then(|| body.remove_devices[0].clone()),
        key_id: key_id(&body.public_key),
    };
    // A rotation keeps every computer: one that leaves a computer out is refused before its
    // approval is used, as a removal is a change of its own.
    if changes_key && wanted.action == Action::Rotate && previous.keys().any(|id| !body.device_keys.contains_key(id)) {
        return Err(AppError::bad_request(
            "A new key keeps every computer: leaving one out is removing it",
        ));
    }
    let approved = changes_key && wanted.is_valid() && state.reauth.take(grant, &user.id, session, &wanted);
    if changes_key && !approved {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "Changing your encryption key needs you to confirm it with your Athion password first",
                "reauth": true,
            })),
        )
            .into_response());
    }
    if !body.remove_devices.is_empty() && !approved {
        return Err(AppError::bad_request(
            "Removing a computer gives the account a new key",
        ));
    }
    if body.sign_out_others && !approved {
        return Err(AppError::bad_request(
            "Signing out your other sessions comes with starting over",
        ));
    }
    // And it holds the latest version's backup key: it shows the key whose hash that version
    // named. A session alone can't. An approved key change needs only its approval: starting over
    // is for someone who lost the backup key.
    if latest > 0 && !approved {
        let verifier: Option<String> = sqlx::query_scalar(
            "SELECT write_verifier FROM dm_key_backups WHERE user_id = ? AND version = ?",
        )
        .bind(&user.id)
        .bind(latest)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
        let shown = body
            .write_proof
            .as_deref()
            .and_then(|p| STANDARD.decode(p).ok())
            .map(|p| STANDARD.encode(Sha256::digest(&p)));
        if verifier.is_none() || shown != verifier {
            return Err(AppError::forbidden(
                "Only a computer that holds your backup key can change it",
            ));
        }
    }
    // Which computers get the backup key. Once set up, a version seals it for a computer the
    // latest version didn't only if that computer is the one writing it: a computer joins by
    // writing itself in, and no computer can add another (one about to be removed can't plant a
    // computer of its own). And it leaves out one the latest sealed it for only as an approved
    // removal or start over (a rotation never does, above): an ordinary write can't lock the
    // others out.
    if latest > 0 {
        let writer = body.writer.as_deref();
        if body.device_keys.keys().any(|id| !previous.contains_key(id) && Some(id.as_str()) != writer) {
            return Err(AppError::bad_request(
                "A version seals your backup key only for your computers and the one writing it",
            ));
        }
        if !approved && previous.keys().any(|id| !body.device_keys.contains_key(id)) {
            return Err(AppError::bad_request(
                "A computer leaves your key backup only when you remove it",
            ));
        }
    }
    // Real use writes a few versions a minute at most. Only versions taken count, and an approved
    // key change never waits.
    let writes = format!("backup:{}", user.id);
    if !approved && !state.limits.allow(&writes, state.config.dm_backup_writes_per_minute, MINUTE) {
        return Err(too_often());
    }
    let version = latest + 1;
    let created_at = now();
    sqlx::query(
        "INSERT INTO dm_key_backups
           (user_id, version, public_key, sealed_key, device_keys, data, created_at, writer, signature, write_verifier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&user.id)
    .bind(version)
    .bind(&body.public_key)
    .bind(&body.sealed_key)
    .bind(Value::Object(body.device_keys).to_string())
    .bind(&body.data)
    .bind(&created_at)
    .bind(&body.writer)
    .bind(&body.signature)
    .bind(&body.write_verifier)
    .execute(&mut *tx)
    .await?;
    let previous = replace_current_key(&mut tx, &user.id, &body.public_key).await?;
    for key in body.past_public_keys.iter().chain([&body.public_key]) {
        if latest == 0 || approved || known_public_key(&mut tx, &user.id, key).await? {
            record_public_key(&mut tx, &user.id, key).await?;
        }
    }
    trim_history(&mut tx, &user.id).await?;
    let mut revoked = remove_devices(&mut tx, &user.id, &body.remove_devices).await?;
    if body.sign_out_others {
        revoked.extend(sign_out_others(&mut tx, &user.id, session).await?);
    }
    prune_versions(&mut tx, &user.id, version).await?;
    tx.commit().await?;
    state.gateway.close_sessions(&revoked).await;

    // The first backup changes what the key is even when it keeps it: from then on it changes
    // only when the person resets or removes a computer, so others start watching it.
    if latest == 0 || previous.as_deref() != Some(body.public_key.as_str()) {
        announce_key_change(state, &user.id).await?;
    }
    state
        .gateway
        .send_to_user(&user.id, &ServerEvent::DmKeyBackupChanged { version })
        .await;
    Ok(Json(json!({ "version": version, "createdAt": created_at })).into_response())
}

/// Records removed computers, signs their sessions out and forgets when they last started.
/// Returns the revoked session tokens, whose connections are to be closed.
async fn remove_devices(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    device_ids: &[String],
) -> sqlx::Result<Vec<String>> {
    let mut revoked = Vec::new();
    for device_id in device_ids {
        sqlx::query(
            "INSERT OR IGNORE INTO dm_removed_devices (user_id, device_id, removed_at) VALUES (?, ?, ?)",
        )
        .bind(user_id)
        .bind(device_id)
        .bind(now())
        .execute(&mut *conn)
        .await?;
        let tokens: Vec<String> = sqlx::query_scalar(
            r#"DELETE FROM "session" WHERE userId = ? AND dm_device_id = ? RETURNING token"#,
        )
        .bind(user_id)
        .bind(device_id)
        .fetch_all(&mut *conn)
        .await?;
        revoked.extend(tokens);
        sqlx::query("DELETE FROM dm_devices WHERE user_id = ? AND id = ?")
            .bind(user_id)
            .bind(device_id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(revoked)
}

/// Signs out every session of the user but `current` (whatever computer, if any, it is; none for
/// ""), and returns their tokens, whose connections are to be closed. Also when the Athion password
/// changes (routes::auth::password).
pub(crate) async fn sign_out_others(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    current: &str,
) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar(r#"DELETE FROM "session" WHERE userId = ? AND token != ? RETURNING token"#)
        .bind(user_id)
        .bind(current)
        .fetch_all(conn)
        .await
}

/// Keeps the newest KEPT_VERSIONS versions, and the newest version of each of up to
/// KEPT_EARLIER_SEALS sealed keys none of those has (none now: see there).
async fn prune_versions(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    newest: i64,
) -> sqlx::Result<()> {
    // Also kept: each of the account's computers' newest version, so versions written in a flood
    // (by a computer still in the account, say) can't push out every one the others wrote.
    sqlx::query(
        "DELETE FROM dm_key_backups WHERE user_id = ?1 AND version <= ?2 - ?3
           AND version NOT IN (
             SELECT MAX(version) FROM dm_key_backups
             WHERE user_id = ?1 AND version <= ?2 - ?3
               AND sealed_key NOT IN (
                 SELECT sealed_key FROM dm_key_backups WHERE user_id = ?1 AND version > ?2 - ?3)
             GROUP BY sealed_key ORDER BY MAX(version) DESC LIMIT ?4)
           AND version NOT IN (
             SELECT MAX(version) FROM dm_key_backups
             WHERE user_id = ?1 AND writer IN (SELECT id FROM dm_devices WHERE user_id = ?1)
             GROUP BY writer)",
    )
    .bind(user_id)
    .bind(newest)
    .bind(KEPT_VERSIONS)
    .bind(KEPT_EARLIER_SEALS)
    .execute(conn)
    .await?;
    Ok(())
}

/// Everyone the user has a DM with.
async fn dm_partners(db: &sqlx::SqlitePool, user_id: &str) -> sqlx::Result<HashSet<String>> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT CASE WHEN user1_id = ?1 THEN user2_id ELSE user1_id END
         FROM dm_channels WHERE user1_id = ?1 OR user2_id = ?1",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    Ok(ids.into_iter().filter(|id| id != user_id).collect())
}

/// Device ids are made by the apps: exactly 16 characters of base64url (letters, digits, `-` and
/// `_`), 12 random bytes. Nothing else is one: not a name an app's lookups could take for something
/// of their own (`constructor`, `__proto__`), so every app reads the same version the same way.
pub(crate) fn valid_device_id(id: &str) -> bool {
    id.len() == DEVICE_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSeen {
    id: String,
    created_at: String,
    last_seen: String,
}

/// GET /api/users/me/dm-devices: when each of the caller's computers last started.
pub async fn list_devices(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<DeviceSeen>>> {
    let devices = sqlx::query_as(
        "SELECT id, created_at, last_seen FROM dm_devices WHERE user_id = ? ORDER BY last_seen DESC",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(devices))
}

/// PUT /api/users/me/dm-devices/{deviceId}: this computer started now. The calling session
/// becomes that computer's, so removing the computer signs it out: 409 if it is already
/// another computer's, 410 if the computer was removed. New ids the latest key backup version
/// doesn't seal are limited to NEW_DEVICES_PER_DAY a day shared by the user's sessions that never
/// proved the password, and as many for each session that did (counted in the database,
/// `dm_device_claims`, so a restart doesn't forget them): 429 `busy` past it. The app claims again
/// before it next writes the keys, by when a session that entered the password is proven.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TouchRequest {
    /// The computer's signing key (base64 JWK), which it signs `proof` with.
    signing_key: Option<String>,
    /// Its signature over this session (session_statement).
    proof: Option<String>,
}

pub async fn touch_device(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    body: Option<Json<TouchRequest>>,
) -> AppResult<StatusCode> {
    if !valid_device_id(&device_id) {
        return Err(AppError::bad_request("Invalid device id"));
    }
    let claim = body.map(|Json(b)| b).unwrap_or_default();
    let valid = claim.signing_key.as_deref().is_none_or(valid_public_key)
        && claim
            .proof
            .as_deref()
            .is_none_or(|p| !p.is_empty() && p.len() <= MAX_SIGNATURE_LEN);
    if !valid {
        return Err(AppError::bad_request("Invalid computer"));
    }
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let removed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM dm_removed_devices WHERE user_id = ? AND device_id = ?)",
    )
    .bind(&user.id)
    .bind(&device_id)
    .fetch_one(&mut *tx)
    .await?;
    if removed {
        return Err(AppError::new(
            StatusCode::GONE,
            "This computer was removed from your account",
        ));
    }
    let session = auth::session_token(&headers).unwrap_or_default();
    let bound: Option<String> =
        sqlx::query_scalar(r#"SELECT dm_device_id FROM "session" WHERE token = ? AND userId = ?"#)
            .bind(session)
            .bind(&user.id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    if bound.as_deref().is_some_and(|d| d != device_id) {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "This session belongs to another computer",
        ));
    }
    let statement = session_statement(&user.id, &device_id, session);
    let proven = |key: &str| {
        claim
            .proof
            .as_deref()
            .is_some_and(|proof| signed_by(key, &statement, proof))
    };
    // The key to keep for the computer: one it proved it holds.
    let new_key = claim.signing_key.as_deref().filter(|k| proven(k));
    if bound.is_none() {
        let registered: Option<Option<String>> =
            sqlx::query_scalar("SELECT signing_key FROM dm_devices WHERE user_id = ? AND id = ?")
                .bind(&user.id)
                .bind(&device_id)
                .fetch_optional(&mut *tx)
                .await?;
        match registered.flatten() {
            // The computer is known by its key: a session is it only if it proves it.
            Some(key) if !proven(&key) => {
                return Err(AppError::new(
                    StatusCode::CONFLICT,
                    "Another computer of yours has this id",
                ));
            }
            Some(_) => {}
            // New, or known from before computers gave their key: the first session to claim it
            // is it, unless another already is.
            None => {
                let taken: bool = sqlx::query_scalar(
                    r#"SELECT EXISTS(SELECT 1 FROM "session" WHERE userId = ? AND dm_device_id = ?)"#,
                )
                .bind(&user.id)
                .bind(&device_id)
                .fetch_one(&mut *tx)
                .await?;
                if taken || (claim.signing_key.is_some() && new_key.is_none()) {
                    return Err(AppError::new(
                        StatusCode::CONFLICT,
                        "Another computer of yours has this id",
                    ));
                }
            }
        }
        sqlx::query(r#"UPDATE "session" SET dm_device_id = ? WHERE token = ? AND userId = ?"#)
            .bind(&device_id)
            .bind(session)
            .bind(&user.id)
            .execute(&mut *tx)
            .await?;
    }
    if !may_claim(&mut tx, &user.id, session, &device_id).await? {
        return Err(AppError::refused(
            StatusCode::TOO_MANY_REQUESTS,
            "busy",
            "Too many new computers today. Try again tomorrow.",
        ));
    }
    let now = now();
    sqlx::query(
        "INSERT INTO dm_devices (user_id, id, created_at, last_seen, signing_key) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, id) DO UPDATE SET last_seen = excluded.last_seen,
           signing_key = COALESCE(dm_devices.signing_key, excluded.signing_key)",
    )
    .bind(&user.id)
    .bind(&device_id)
    .bind(&now)
    .bind(&now)
    .bind(new_key)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Whether the session `session` of `user_id` may claim the computer id `device_id` now, counting
/// it if it is new. One the user has (dm_devices), or one the latest key backup version seals,
/// always may; a new one only while fewer than NEW_DEVICES_PER_DAY were claimed in the last day by
/// this session, if it proved the password, or else by all the user's sessions that hadn't.
async fn may_claim(conn: &mut sqlx::SqliteConnection, user_id: &str, session: &str, device_id: &str) -> sqlx::Result<bool> {
    let known: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM dm_devices WHERE user_id = ? AND id = ?)")
        .bind(user_id)
        .bind(device_id)
        .fetch_one(&mut *conn)
        .await?;
    let latest: Option<String> = sqlx::query_scalar(
        "SELECT device_keys FROM dm_key_backups WHERE user_id = ? ORDER BY version DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    let sealed = latest
        .and_then(|keys| serde_json::from_str::<Map<String, Value>>(&keys).ok())
        .is_some_and(|keys| keys.contains_key(device_id));
    if known || sealed {
        return Ok(true);
    }
    let day_ago = (chrono::Utc::now() - chrono::Duration::days(1)).to_rfc3339();
    sqlx::query("DELETE FROM dm_device_claims WHERE user_id = ? AND claimed_at < ?")
        .bind(user_id)
        .bind(&day_ago)
        .execute(&mut *conn)
        .await?;
    let (session_id, proven): (String, bool) =
        sqlx::query_as(r#"SELECT id, password_proven != 0 FROM "session" WHERE token = ? AND userId = ?"#)
            .bind(session)
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?;
    let claimed: i64 = if proven {
        sqlx::query_scalar("SELECT COUNT(*) FROM dm_device_claims WHERE user_id = ? AND proven = 1 AND session_id = ?")
            .bind(user_id)
            .bind(&session_id)
            .fetch_one(&mut *conn)
            .await?
    } else {
        sqlx::query_scalar("SELECT COUNT(*) FROM dm_device_claims WHERE user_id = ? AND proven = 0")
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?
    };
    if claimed >= NEW_DEVICES_PER_DAY {
        return Ok(false);
    }
    sqlx::query(
        "INSERT OR IGNORE INTO dm_device_claims (user_id, device_id, claimed_at, session_id, proven) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(device_id)
    .bind(now())
    .bind(&session_id)
    .bind(proven)
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

/// The other person in a DM the caller is in.
async fn other_participant(
    db: &sqlx::SqlitePool,
    dm_channel_id: &str,
    user_id: &str,
) -> AppResult<String> {
    match dm_participants(db, dm_channel_id).await? {
        Some((a, b)) if a == user_id => Ok(b),
        Some((a, b)) if b == user_id => Ok(a),
        _ => Err(AppError::forbidden("Not a participant in this DM")),
    }
}

#[derive(Deserialize)]
pub struct ShareKeysRequest {
    data: String,
}

/// POST /api/dms/{dmChannelId}/key-shares: earlier conversation keys for the other person in
/// the DM, sealed under the current conversation key. They hear `dm_key_share`. Only the
/// sender's newest KEPT_SHARES in the DM are kept.
pub async fn share_keys(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Path(dm_channel_id): Path<String>,
    Json(body): Json<ShareKeysRequest>,
) -> AppResult<StatusCode> {
    let recipient = other_participant(&state.db, &dm_channel_id, &user.id).await?;
    // Notes to yourself open only with the account's own keys, never a shared one (docs/E2EE.md,
    // "Notes to yourself"): there is nobody to share with.
    if recipient == user.id {
        return Err(AppError::bad_request("There are no keys to share with yourself"));
    }
    // Once set up, keys are shared only from one of the account's computers, as DMs are sent.
    let session = auth::session_token(&headers).unwrap_or_default();
    if !acts_for_keys(&state.db, &user.id, session).await? {
        return Err(AppError::forbidden("Only one of your computers can share your keys"));
    }
    if body.data.is_empty() || body.data.len() > MAX_SHARE_LEN {
        return Err(AppError::bad_request("Invalid key share"));
    }
    // Each share costs the other person's app some work: a few a minute is plenty.
    let key = format!("share:{}:{dm_channel_id}", user.id);
    if !state.limits.allow(&key, state.config.dm_shares_per_minute, Duration::from_secs(60)) {
        return Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many shares in this conversation. Try again in a minute.",
        ));
    }
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "INSERT INTO dm_key_shares (id, dm_channel_id, sender_id, recipient_id, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&dm_channel_id)
    .bind(&user.id)
    .bind(&recipient)
    .bind(&body.data)
    .bind(now())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM dm_key_shares WHERE dm_channel_id = ?1 AND sender_id = ?2
           AND rowid NOT IN (
             SELECT rowid FROM dm_key_shares WHERE dm_channel_id = ?1 AND sender_id = ?2
             ORDER BY created_at DESC, rowid DESC LIMIT ?3)",
    )
    .bind(&dm_channel_id)
    .bind(&user.id)
    .bind(KEPT_SHARES)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let event = ServerEvent::DmKeyShare { dm_channel_id };
    state.gateway.send_to_user(&recipient, &event).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct KeyShare {
    id: String,
    sender_id: String,
    data: String,
    created_at: String,
}

/// GET /api/dms/{dmChannelId}/key-shares: the shares made for the caller in this DM, oldest first.
pub async fn list_key_shares(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(dm_channel_id): Path<String>,
) -> AppResult<Json<Value>> {
    other_participant(&state.db, &dm_channel_id, &user.id).await?;
    let items: Vec<KeyShare> = sqlx::query_as(
        "SELECT id, sender_id, data, created_at FROM dm_key_shares
         WHERE dm_channel_id = ? AND recipient_id = ? ORDER BY created_at",
    )
    .bind(&dm_channel_id)
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!({ "items": items })))
}

#[cfg(test)]
mod tests {
    use super::{valid_device_id, valid_public_key};

    #[test]
    fn device_ids_are_sixteen_characters_of_base64url() {
        // As both apps make them: 12 random bytes, base64url.
        assert!(valid_device_id("hXVd5kcwDxMbTNmP"));
        assert!(valid_device_id("bWFjLW1pbmktMDA0"));
        assert!(valid_device_id("-_-_-_-_-_-_-_-_"));
        // Names an app's own lookups would take for something of their own, and anything else.
        for id in ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "", "hXVd5kcwDxMbTNm", "hXVd5kcwDxMbTNmPx", "hXVd5kcwDxMbTN P", "hXVd5kcwDxMbTN+P", "hXVd5kcwDxMbTN/P", "hXVd5kcwDxMbTNm="] {
            assert!(!valid_device_id(id), "{id:?}");
        }
        assert!(!valid_device_id("__proto__\0\0\0\0\0\0\0"));
        // Sixteen bytes, but not sixteen characters of base64url.
        assert!(!valid_device_id("hXVd5kcwDxMbTNé"));
    }

    #[test]
    fn only_points_on_p256_are_public_keys() {
        // A key WebCrypto exported, as 0.6 and later apps upload it.
        let real = "eyJrZXlfb3BzIjpbXSwiZXh0Ijp0cnVlLCJrdHkiOiJFQyIsIngiOiIxNHJIMWFyVl9nZVJLUTdsWDJBa3Q0NGtFVmN3ajNRdjREM0JWdmxBZzVZIiwieSI6IlpnR2hjbmwyTnBzSVVqMDNiTGhjRktjaFlrelJyUVEzX1hQdG9CWm9MTlUiLCJjcnYiOiJQLTI1NiJ9";
        assert!(valid_public_key(real));
        // Zeros aren't on the curve; nor is anything that isn't a P-256 JWK.
        let zeros = STANDARD_JWK_ZEROS;
        assert!(!valid_public_key(zeros));
        assert!(!valid_public_key("dGVzdC1rZXk="));
        assert!(!valid_public_key("not base64!"));
    }

    const STANDARD_JWK_ZEROS: &str = "eyJrdHkiOiJFQyIsImNydiI6IlAtMjU2IiwieCI6IkFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUEiLCJ5IjoiQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQSJ9";
}
