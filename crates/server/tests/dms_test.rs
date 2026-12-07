mod common;

use axum::http::StatusCode;
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// A DM channel between the two users, stored as the server stores one (lowest id first).
async fn dm_between(pool: &SqlitePool, a: &str, b: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')",
    )
    .bind(&id)
    .bind(a.min(b))
    .bind(a.max(b))
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn create_dm_channel() {
    let (server, pool) = common::setup().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;

    let mut ids = Vec::new();
    // Again: the same channel.
    for _ in 0..2 {
        let res = server
            .post("/api/dms")
            .authorization_bearer(&alice)
            .json(&json!({ "userId": bob_id }))
            .await;
        res.assert_status_ok();
        let body: Value = res.json();
        assert_eq!(body["otherUser"]["username"], "bob");
        ids.push(body["id"].as_str().unwrap().to_string());
    }
    assert_eq!(ids[0], ids[1]);
}

#[tokio::test]
async fn list_dm_channels() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    dm_between(&pool, &alice_id, &bob_id).await;

    let body: Vec<Value> = server
        .get("/api/dms")
        .authorization_bearer(&alice)
        .await
        .json();
    assert_eq!(body.len(), 1);
    assert_eq!(body[0]["otherUser"]["username"], "bob");
}

#[tokio::test]
async fn list_dm_messages_paginated() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    for i in 0..3 {
        sqlx::query(
            "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at) VALUES (?, ?, ?, ?, 0, ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&dm)
        .bind(&alice_id)
        .bind(format!("encrypted msg {i}"))
        .bind(format!("2026-01-0{}T00:00:00Z", i + 1))
        .execute(&pool)
        .await
        .unwrap();
    }

    let path = format!("/api/dms/{dm}/messages");
    let body: Value = server.get(&path).authorization_bearer(&alice).await.json();
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);

    // Before the newest message: the two older ones, oldest first.
    let body: Value = server
        .get(&path)
        .add_query_param("cursor", items[2]["createdAt"].as_str().unwrap())
        .authorization_bearer(&alice)
        .await
        .json();
    let ciphertexts: Vec<&str> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["ciphertext"].as_str().unwrap())
        .collect();
    assert_eq!(ciphertexts, ["encrypted msg 0", "encrypted msg 1"]);
    assert_eq!(body["hasMore"], false);
}

#[tokio::test]
async fn dm_messages_non_participant_returns_403() {
    let (server, pool) = common::setup().await;
    let (alice_id, _) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;

    server
        .get(&format!("/api/dms/{dm}/messages"))
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);
}

/// Stores an encrypted DM as the server does.
async fn store_dm(pool: &SqlitePool, dm: &str, sender: &str, ciphertext: &str, created_at: &str) {
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at) VALUES (?, ?, ?, ?, 1, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(dm)
    .bind(sender)
    .bind(ciphertext)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
}

fn ciphertexts(body: &Value) -> Vec<String> {
    body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["ciphertext"].as_str().unwrap().to_string())
        .collect()
}

/// Searching a DM sends no search words (docs/E2EE.md, "Links and search"): the server hands
/// over the newest messages, oldest first, and the app decrypts and matches them.
#[tokio::test]
async fn dm_search_takes_no_search_words() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    for i in 0..3 {
        let at = format!("2026-01-0{}T00:00:00Z", i + 1);
        store_dm(&pool, &dm, &bob_id, &format!("sealed {i}"), &at).await;
    }

    let res = server
        .get(&format!("/api/dms/{dm}/messages/search"))
        .authorization_bearer(&alice)
        .await;
    res.assert_status_ok();
    assert_eq!(
        ciphertexts(&res.json()),
        ["sealed 0", "sealed 1", "sealed 2"]
    );
}

/// An older app still adds what it searches for, as `q`: it keeps working, and the words change
/// nothing (the server can't read the messages, so it never could search them).
#[tokio::test]
async fn dm_search_ignores_an_older_apps_search_words() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    for (sender, ciphertext, at) in [
        (&alice_id, "sealed first", "2026-01-01T00:00:00Z"),
        (&bob_id, "sealed second", "2026-01-02T00:00:00Z"),
    ] {
        store_dm(&pool, &dm, sender, ciphertext, at).await;
    }
    let path = format!("/api/dms/{dm}/messages/search");

    let without: Value = server.get(&path).authorization_bearer(&alice).await.json();
    assert_eq!(ciphertexts(&without), ["sealed first", "sealed second"]);
    for q in ["divorce lawyer", "sealed first", ""] {
        let res = server
            .get(&path)
            .add_query_param("q", q)
            .authorization_bearer(&alice)
            .await;
        res.assert_status_ok();
        assert_eq!(res.json::<Value>(), without, "q={q:?}");
    }
}

#[tokio::test]
async fn dm_search_non_participant_returns_403() {
    let (server, pool) = common::setup().await;
    let (alice_id, _) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    store_dm(&pool, &dm, &alice_id, "sealed", "2026-01-01T00:00:00Z").await;

    server
        .get(&format!("/api/dms/{dm}/messages/search"))
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);
}
