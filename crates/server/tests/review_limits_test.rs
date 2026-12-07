//! Adversarial review (2026-12-06): what one account can store with the DM key routes. Each
//! test asserts a cap the server should have and FAILS while there is none.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::{json, Value};

async fn dm_between(pool: &sqlx::SqlitePool, a: &str, b: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')")
        .bind(&id)
        .bind(a.min(b))
        .bind(a.max(b))
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn history_len(server: &TestServer, token: &str, user_id: &str) -> usize {
    let keys: Value = server
        .get(&format!("/api/users/{user_id}/public-keys"))
        .authorization_bearer(token)
        .await
        .json();
    keys["keys"].as_array().unwrap().len()
}

/// A contact (or their stolen session) grows their key history without limit, through the 0.6
/// route, even after setting up (409, but recorded, and nobody is told). Every partner's app
/// fetches and tries all of it.
#[tokio::test]
async fn key_history_has_no_cap() {
    let (server, pool) = common::setup().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let (mallory_id, mallory) = common::create_test_user(&pool, "mallory").await;
    for i in 0..600 {
        let status = server
            .put("/api/users/me/public-key")
            .authorization_bearer(&mallory)
            .json(&json!({ "publicKey": common::public_key(i) }))
            .await
            .status_code();
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    // Set up, then keep uploading through the 0.6 route: 409, but recorded.
    let backup = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": common::public_key(0), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": "ring", "pastPublicKeys": [],
    }));
    let status = server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(&mallory)
        .add_header("x-flux-reauth", common::grant_for(&server, &mallory, &backup).await)
        .json(&backup)
        .await
        .status_code();
    assert_eq!(status, StatusCode::OK);
    for i in 600..700 {
        let status = server
            .put("/api/users/me/public-key")
            .authorization_bearer(&mallory)
            .json(&json!({ "publicKey": common::public_key(i) }))
            .await
            .status_code();
        assert_eq!(status, StatusCode::CONFLICT);
    }
    let len = history_len(&server, &alice, &mallory_id).await;
    assert!(len <= 256, "Alice's app is handed {len} keys of Mallory's to try on every message");
}

/// A DM partner posts as many 64 KB key shares as they like; the other person's app downloads
/// and tries every one each time the conversation opens.
#[tokio::test]
async fn key_shares_have_no_cap() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (mallory_id, mallory) = common::create_test_user(&pool, "mallory").await;
    let dm = dm_between(&pool, &alice_id, &mallory_id).await;
    let blob = "A".repeat(64 * 1024);
    for _ in 0..200 {
        let status = server
            .post(&format!("/api/dms/{dm}/key-shares"))
            .authorization_bearer(&mallory)
            .json(&json!({ "data": blob }))
            .await
            .status_code();
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    let shares: Value = server
        .get(&format!("/api/dms/{dm}/key-shares"))
        .authorization_bearer(&alice)
        .await
        .json();
    let n = shares["items"].as_array().unwrap().len();
    assert!(n <= 16, "{n} shares ({} MB) handed to Alice's app in one answer", n * 64 / 1024);
}

/// One session writes 1 MB backup versions back to back; none is ever deleted.
#[tokio::test]
async fn backup_versions_have_no_cap() {
    let (server, pool) = common::setup().await;
    let (_, mallory) = common::create_test_user(&pool, "mallory").await;
    let data = "A".repeat(1 << 20);
    for v in 0..40 {
        let body = common::as_computer(json!({
            "expectedVersion": v, "publicKey": common::public_key(0), "sealedKey": "c2VhbGVk",
            "deviceKeys": {}, "data": data, "pastPublicKeys": [],
        }));
        common::bind(&server, &mallory, &body).await;
        let status = server
            .put("/api/users/me/dm-key-backup")
            .authorization_bearer(&mallory)
            .add_header("x-flux-reauth", common::grant_for(&server, &mallory, &body).await)
            .json(&body)
            .await
            .status_code();
        assert_eq!(status, StatusCode::OK);
    }
    let stored: i64 = sqlx::query_scalar("SELECT SUM(LENGTH(data)) FROM dm_key_backups")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(stored <= 8 << 20, "{} MB of backups stored for one account", stored >> 20);
}
