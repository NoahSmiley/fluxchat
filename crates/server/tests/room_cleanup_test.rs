mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect};
use serde_json::json;

async fn room_exists(pool: &sqlx::SqlitePool, room_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM channels WHERE id = ?")
        .bind(room_id)
        .fetch_one(pool)
        .await
        .unwrap()
        > 0
}

// The test config uses a 2-second cleanup delay (vs 120s production default)
// so tests can verify actual room deletion without long waits.

#[tokio::test]
async fn cleanup_timer_scheduled_on_last_leave() {
    let (base, pool) = start_server().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let room_id = common::create_room(&pool, &server_id, "Temp Room", &user_id).await;

    let mut ws = ws_connect(&base, &token).await;
    drain_messages(&mut ws).await;

    // Join voice in the room
    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    drain_messages(&mut ws).await;

    // Leave voice
    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "leave"}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    // Room should still exist (cleanup timer is 2s in test config, not immediate)
    assert!(
        room_exists(&pool, &room_id).await,
        "Room should still exist immediately after leave (timer is scheduled, not fired)"
    );
}

#[tokio::test]
async fn cleanup_cancelled_on_rejoin() {
    let (base, pool) = start_server().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let room_id = common::create_room(&pool, &server_id, "Resilient Room", &user_id).await;

    let mut ws = ws_connect(&base, &token).await;
    drain_messages(&mut ws).await;

    // Join → leave → rejoin quickly
    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    drain_messages(&mut ws).await;

    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "leave"}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    // Rejoin before cleanup fires
    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    // Room should definitely still exist
    assert!(
        room_exists(&pool, &room_id).await,
        "Room should survive after rejoin cancels cleanup"
    );
}

#[tokio::test]
async fn cleanup_deletes_room_and_broadcasts() {
    // This test verifies that after the cleanup delay, a non-persistent empty room
    // is deleted and a room_deleted event is broadcast.
    // Test config uses 2s delay + 5s re-check grace period.
    let (base, pool) = start_server().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let room_id = common::create_room(&pool, &server_id, "Doomed Room", &user_id).await;
    // A message in the room, indexed for search as sent messages are.
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES ('m1', ?, ?, 'hi', '')",
    )
    .bind(&room_id)
    .bind(&user_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('m1', 'hi')")
        .execute(&pool)
        .await
        .unwrap();

    let mut ws = ws_connect(&base, &token).await;
    drain_messages(&mut ws).await;

    // Join and leave voice
    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    drain_messages(&mut ws).await;

    send_json(
        &mut ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "leave"}),
    )
    .await;

    // Wait for the 2s cleanup delay + 5s re-check + margin
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;

    // Room should be deleted
    assert!(
        !room_exists(&pool, &room_id).await,
        "Non-persistent empty room should be auto-deleted after cleanup delay"
    );
    // ...with its messages, out of the search index too.
    let indexed: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages_fts")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        indexed, 0,
        "the room's messages should leave the search index"
    );

    // Check for room_deleted broadcast
    let msgs = drain_messages(&mut ws).await;
    let has_deleted = msgs
        .iter()
        .any(|m| m["type"] == "room_deleted" && m["channelId"] == room_id);
    assert!(
        has_deleted,
        "Should receive room_deleted event after cleanup"
    );
}
