#![allow(dead_code)]

pub mod apns;
pub mod ws_helpers;

use axum_test::TestServer;
use flux_server::{auth, config::Config, db, routes, AppState};
use sqlx::sqlite::{SqlitePool, SqlitePoolOptions};
use std::sync::Arc;

pub const UPLOAD_DIR: &str = "/tmp/flux-test-uploads";

/// What Athion knows test deployments by (Config::athion_app_secret).
pub const ATHION_APP_SECRET: &str = "test-athion-app-secret-0123456789abcdef";

/// A DM public key as the apps send it, base64 of a P-256 JWK: a different point for each `n`.
/// A public key's id as the apps make it (routes::keys key_id): base64url of SHA-256 over the
/// point's coordinates. Empty if `wire` isn't a key.
pub fn key_id(wire: &str) -> String {
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use base64::Engine;
    use sha2::{Digest, Sha256};
    let jwk: serde_json::Value = STANDARD
        .decode(wire)
        .ok()
        .and_then(|json| serde_json::from_slice(&json).ok())
        .unwrap_or_default();
    let coordinate = |name: &str| jwk[name].as_str().and_then(|c| URL_SAFE_NO_PAD.decode(c).ok()).unwrap_or_default();
    let mut point = coordinate("x");
    point.extend(coordinate("y"));
    if point.len() != 64 {
        return String::new();
    }
    URL_SAFE_NO_PAD.encode(Sha256::digest(&point))
}

/// What the approval for a key backup write must allow (crate::reauth::Binding): the removal
/// (of the one computer it names) or the start over it is, to its key.
pub fn binding_for(body: &serde_json::Value) -> serde_json::Value {
    let key_id = key_id(body["publicKey"].as_str().unwrap_or_default());
    if body["expectedVersion"] == serde_json::json!(0) {
        return serde_json::json!({ "action": "setup", "keyId": key_id });
    }
    match body["removeDevices"].as_array() {
        Some(removed) if removed.len() == 1 && body["signOutOthers"] != serde_json::json!(true) => {
            serde_json::json!({ "action": "remove", "deviceId": removed[0], "keyId": key_id })
        }
        _ => serde_json::json!({ "action": "start-over", "keyId": key_id }),
    }
}

/// A grant from a test deployment for the key backup write `body` (setting up, starting over or a
/// removal), as the app gets one from a fresh Athion approval.
pub async fn grant_for(server: &TestServer, token: &str, body: &serde_json::Value) -> String {
    let answer: serde_json::Value = server
        .post("/api/auth/test-reauth")
        .authorization_bearer(token)
        .json(&binding_for(body))
        .await
        .json();
    answer["grant"].as_str().unwrap_or_default().to_string()
}

/// A write key as a computer makes one from its backup key (here a fixed one): every version a
/// test writes shows it and names its hash, as the versions of one backup key do (routes::keys).
pub fn write_key() -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    STANDARD.encode([7u8; 32])
}

/// What a computer's key backup version carries besides its content: who wrote it (if `body`
/// doesn't say), the write key it shows and the hash of the next one.
pub fn as_computer(mut body: serde_json::Value) -> serde_json::Value {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use sha2::{Digest, Sha256};
    if body.get("writer").is_none() {
        body["writer"] = serde_json::json!("test-computer");
    }
    let key = STANDARD.decode(write_key()).unwrap();
    body["writeVerifier"] = serde_json::json!(STANDARD.encode(Sha256::digest(&key)));
    body["writeProof"] = serde_json::json!(write_key());
    body
}

/// Says the session `token` is the computer that writes `body`, as the app does when it starts.
pub async fn bind(server: &TestServer, token: &str, body: &serde_json::Value) {
    let writer = body["writer"].as_str().filter(|w| {
        !w.is_empty() && w.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if let Some(writer) = writer {
        server
            .put(&format!("/api/users/me/dm-devices/{writer}"))
            .authorization_bearer(token)
            .await;
    }
}

pub fn public_key(n: u64) -> String {
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use base64::Engine;
    use p256::elliptic_curve::sec1::ToEncodedPoint;
    let point = (p256::ProjectivePoint::GENERATOR * p256::Scalar::from(n + 1)).to_affine();
    let encoded = point.to_encoded_point(false);
    let jwk = serde_json::json!({
        "kty": "EC",
        "crv": "P-256",
        "x": URL_SAFE_NO_PAD.encode(encoded.x().expect("x")),
        "y": URL_SAFE_NO_PAD.encode(encoded.y().expect("y")),
    });
    STANDARD.encode(jwk.to_string())
}

/// The app with a fresh database, driven in-process.
pub async fn setup() -> (TestServer, SqlitePool) {
    let pool = setup_test_db().await;
    (serve(pool.clone(), test_config()), pool)
}

/// The app on `pool` with `config`, driven in-process.
pub fn serve(pool: SqlitePool, config: Config) -> TestServer {
    TestServer::new(routes::build_router(test_state(pool, config))).expect("test server")
}

/// An in-memory database with the server's schema. One connection, because
/// every connection to `sqlite::memory:` opens a separate database.
pub async fn setup_test_db() -> SqlitePool {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .expect("in-memory database");
    db::migrate(&pool).await.expect("schema migration");
    pool
}

pub fn test_config() -> Config {
    Config {
        auth_secret: "test-secret".into(),
        upload_dir: UPLOAD_DIR.into(),
        max_upload_bytes: 10 * 1024 * 1024,
        room_cleanup_delay_secs: 2,
        athion_url: "http://localhost:0".into(),
        athion_app_secret: Some(ATHION_APP_SECRET.into()),
        // Tests that post many key shares are about what is kept, not how fast; the limit's own
        // test sets it (dm_keys_test.rs).
        dm_shares_per_minute: 1_000,
        dm_backup_writes_per_minute: 1_000,
        dm_backup_refusals_per_minute: 1_000,
        sign_in_starts_per_minute: 1_000,
        approval_starts_per_minute: 1_000,
        // A dropped connection's seat in a call is held this long before it leaves (15 seconds in
        // use); voice_grace_test.rs sets its own.
        voice_grace: std::time::Duration::from_millis(300),
        ..Config::default()
    }
}

pub fn test_state(pool: SqlitePool, config: Config) -> Arc<AppState> {
    std::fs::create_dir_all(&config.upload_dir).expect("upload directory");
    Arc::new(AppState::new(pool, config).expect("app state"))
}

/// A user with email `{username}@test.com` and a signed-in session.
/// Returns `(user_id, session_token)`.
pub async fn create_test_user(pool: &SqlitePool, username: &str) -> (String, String) {
    let user_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "user" (id, name, username, email, emailVerified, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, 0, ?, ?)"#,
    )
    .bind(&user_id)
    .bind(username)
    .bind(username)
    .bind(format!("{username}@test.com"))
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await
    .unwrap();

    let token = auth::create_session(pool, &user_id).await.unwrap();
    (user_id, token)
}

/// Create a test server with owner membership and default channel.
pub async fn create_test_server(pool: &SqlitePool, owner_id: &str, name: &str) -> String {
    let server_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query(
        "INSERT INTO servers (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&server_id)
    .bind(name)
    .bind(owner_id)
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&now)
    .execute(pool)
    .await
    .unwrap();

    sqlx::query("INSERT INTO memberships (user_id, server_id, role, joined_at, role_updated_at) VALUES (?, ?, 'owner', ?, ?)")
        .bind(owner_id).bind(&server_id).bind(&now).bind(&now)
        .execute(pool).await.unwrap();

    sqlx::query("INSERT INTO channels (id, server_id, name, type, position, created_at) VALUES (?, ?, 'general', 'text', 0, ?)")
        .bind(uuid::Uuid::new_v4().to_string()).bind(&server_id).bind(&now)
        .execute(pool).await.unwrap();

    server_id
}

/// Create a voice channel in a server.
pub async fn create_voice_channel(pool: &SqlitePool, server_id: &str, name: &str) -> String {
    let channel_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO channels (id, server_id, name, type, position, created_at) VALUES (?, ?, ?, 'voice', 99, ?)")
        .bind(&channel_id).bind(server_id).bind(name).bind(&now)
        .execute(pool).await.unwrap();
    channel_id
}

/// Create a text channel in a server.
pub async fn create_text_channel(pool: &SqlitePool, server_id: &str, name: &str) -> String {
    let channel_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO channels (id, server_id, name, type, position, created_at) VALUES (?, ?, ?, 'text', 99, ?)")
        .bind(&channel_id).bind(server_id).bind(name).bind(&now)
        .execute(pool).await.unwrap();
    channel_id
}

/// Create a room (voice channel with is_room=1) in a server.
pub async fn create_room(
    pool: &SqlitePool,
    server_id: &str,
    name: &str,
    creator_id: &str,
) -> String {
    let channel_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO channels (id, server_id, name, type, position, created_at, is_room, creator_id) VALUES (?, ?, ?, 'voice', 99, ?, 1, ?)")
        .bind(&channel_id).bind(server_id).bind(name).bind(&now).bind(creator_id)
        .execute(pool).await.unwrap();
    channel_id
}

/// Add a member to a server with the given role.
pub async fn add_member(pool: &SqlitePool, user_id: &str, server_id: &str, role: &str) {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO memberships (user_id, server_id, role, joined_at, role_updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind(user_id).bind(server_id).bind(role).bind(&now).bind(&now)
        .execute(pool).await.unwrap();
}

/// Create a test attachment record (no actual file on disk).
pub async fn create_test_attachment(
    pool: &SqlitePool,
    uploader_id: &str,
    filename: &str,
    content_type: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("INSERT INTO attachments (id, message_id, uploader_id, filename, content_type, size, created_at) VALUES (?, NULL, ?, ?, ?, 1024, ?)")
        .bind(&id).bind(uploader_id).bind(filename).bind(content_type).bind(&now)
        .execute(pool).await.unwrap();
    id
}

/// Link a Spotify account for a user.
pub async fn link_spotify_account(pool: &SqlitePool, user_id: &str, display_name: &str) {
    let now = chrono::Utc::now().to_rfc3339();
    let expires = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let account_id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "account" (id, userId, accountId, providerId, accessToken, refreshToken, accessTokenExpiresAt, scope, createdAt, updatedAt)
           VALUES (?, ?, ?, 'spotify', 'test-access-token', 'test-refresh-token', ?, 'streaming', ?, ?)"#
    )
    .bind(&account_id).bind(user_id).bind(display_name).bind(&expires).bind(&now).bind(&now)
    .execute(pool).await.unwrap();
}

/// A server owned by `owner_id` with one voice channel; returns `(server_id, voice_channel_id)`.
pub async fn create_server_with_voice_channel(
    pool: &SqlitePool,
    owner_id: &str,
) -> (String, String) {
    let server_id = create_test_server(pool, owner_id, "Test Server").await;
    let channel_id = create_voice_channel(pool, &server_id, "Lounge").await;
    (server_id, channel_id)
}
