//! DM keys (docs/E2EE.md, "Direct messages"). The server keeps every DM public key each user has
//! had, each account's key ring sealed with a backup key it never sees, when each of the
//! account's computers last started, and conversation keys people re-share. Private keys,
//! backup keys and recovery keys never reach it.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::Arc;

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::reauth;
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
const MAX_DEVICE_ID_LEN: usize = 64;
const MAX_SHARE_LEN: usize = 64 * 1024;

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn check_public_key(key: &str) -> AppResult<()> {
    if key.is_empty() || key.len() > MAX_PUBLIC_KEY_LEN {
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
/// Every key goes into the history; it becomes the current key only while the account has no
/// key backup. Once it has one, the backup alone sets the current key and this answers 409
/// (0.6 apps only log that), which ends computers taking turns at replacing it.
pub async fn set_public_key(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<SetPublicKeyRequest>,
) -> AppResult<StatusCode> {
    check_public_key(&body.public_key)?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    record_public_key(&mut tx, &user.id, &body.public_key).await?;
    if has_backup(&mut tx, &user.id).await? {
        tx.commit().await?;
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "This account's DM key comes from its key backup",
        ));
    }
    let previous = replace_current_key(&mut tx, &user.id, &body.public_key).await?;
    tx.commit().await?;
    if previous.as_deref() != Some(body.public_key.as_str()) {
        announce_key_change(&state, &user.id).await?;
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
    first_seen: String,
    last_seen: String,
}

/// GET /api/users/{userId}/public-keys: the current key, whether it comes from a key backup
/// (`setUp`: it changes only when the person resets or removes a computer), and every key the
/// user has had, most recently seen first.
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
        "SELECT public_key, first_seen, last_seen FROM dm_public_keys WHERE user_id = ?
         ORDER BY last_seen DESC, first_seen DESC",
    )
    .bind(&user_id)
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
    const COLUMNS: &str = "SELECT version, public_key, sealed_key, device_keys, data, created_at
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

/// GET /api/users/me/dm-key-backups: every version's sealed backup key, newest first, so an
/// app can tell which version an older recovery key opens.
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
    /// The ring's earlier public keys, added to the key history.
    #[serde(default)]
    past_public_keys: Vec<String>,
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
            });
        if valid {
            Ok(())
        } else {
            Err(AppError::bad_request("Invalid key backup"))
        }
    }
}

/// PUT /api/users/me/dm-key-backup: stores the next version of the caller's key backup, if
/// `expectedVersion` is still the latest; otherwise 409 with the latest version, and the app
/// merges and tries again. The backup's key becomes the account's current key, and every key
/// it lists goes into the history. People with DMs with the user hear `dm_key_changed` when
/// the current key changes and on the first backup; the user's own connections hear
/// `dm_key_backup_changed`.
///
/// Once the account is set up (it has a backup), a version that changes its current key
/// (starting over, removing a computer) needs a grant from a fresh Athion approval in
/// `x-flux-reauth` (crate::reauth); without one it is refused with 403 `{"reauth": true}`, so
/// a stolen session token alone can't change the key. The first backup needs none: until then
/// the key is 0.6's, which any of the person's installs may replace, and setting up may keep
/// another of their computers' keys.
pub async fn put_backup(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    headers: HeaderMap,
    Json(body): Json<PutBackupRequest>,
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
    let changes_key = latest > 0
        && current
            .as_deref()
            .is_some_and(|key| key != body.public_key);
    let grant = headers
        .get(reauth::HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let session = auth::session_token(&headers).unwrap_or_default();
    if changes_key && !state.reauth.is_valid(grant, &user.id, session) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "Changing your encryption key needs you to approve it in Athion first",
                "reauth": true,
            })),
        )
            .into_response());
    }
    let version = latest + 1;
    sqlx::query(
        "INSERT INTO dm_key_backups (user_id, version, public_key, sealed_key, device_keys, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&user.id)
    .bind(version)
    .bind(&body.public_key)
    .bind(&body.sealed_key)
    .bind(Value::Object(body.device_keys).to_string())
    .bind(&body.data)
    .bind(now())
    .execute(&mut *tx)
    .await?;
    let previous = replace_current_key(&mut tx, &user.id, &body.public_key).await?;
    for key in body.past_public_keys.iter().chain([&body.public_key]) {
        record_public_key(&mut tx, &user.id, key).await?;
    }
    tx.commit().await?;
    if changes_key {
        state.reauth.consume(grant);
    }

    // The first backup changes what the key is even when it keeps it: from then on it changes
    // only when the person resets or removes a computer, so others start watching it.
    if latest == 0 || previous.as_deref() != Some(body.public_key.as_str()) {
        announce_key_change(&state, &user.id).await?;
    }
    state
        .gateway
        .send_to_user(&user.id, &ServerEvent::DmKeyBackupChanged { version })
        .await;
    Ok(Json(json!({ "version": version })).into_response())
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

/// Device ids are made by the apps: short, and base64url (letters, digits, `-` and `_`).
fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_DEVICE_ID_LEN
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

/// PUT /api/users/me/dm-devices/{deviceId}: this computer started now.
pub async fn touch_device(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(device_id): Path<String>,
) -> AppResult<StatusCode> {
    if !valid_device_id(&device_id) {
        return Err(AppError::bad_request("Invalid device id"));
    }
    let now = now();
    sqlx::query(
        "INSERT INTO dm_devices (user_id, id, created_at, last_seen) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, id) DO UPDATE SET last_seen = excluded.last_seen",
    )
    .bind(&user.id)
    .bind(&device_id)
    .bind(&now)
    .bind(&now)
    .execute(&state.db)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/users/me/dm-devices/{deviceId}. Removing a computer from the account is the
/// app's new key backup without it; this only forgets when it was last seen.
pub async fn forget_device(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(device_id): Path<String>,
) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM dm_devices WHERE user_id = ? AND id = ?")
        .bind(&user.id)
        .bind(&device_id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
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
/// the DM, sealed under the current conversation key. They hear `dm_key_share`.
pub async fn share_keys(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(dm_channel_id): Path<String>,
    Json(body): Json<ShareKeysRequest>,
) -> AppResult<StatusCode> {
    let recipient = other_participant(&state.db, &dm_channel_id, &user.id).await?;
    if body.data.is_empty() || body.data.len() > MAX_SHARE_LEN {
        return Err(AppError::bad_request("Invalid key share"));
    }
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
    .execute(&state.db)
    .await?;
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
