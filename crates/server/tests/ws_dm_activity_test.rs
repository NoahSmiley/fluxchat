mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect};
use serde_json::json;

/// A DM is stored and reaches the other person in it; someone else's goes nowhere.
#[tokio::test]
async fn dms_are_stored_and_delivered_to_their_two_people() {
    let (base, pool) = start_server().await;
    let (alice_id, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob_token) = common::create_test_user(&pool, "bob").await;
    let (_, charlie_token) = common::create_test_user(&pool, "charlie").await;
    let dm_id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')",
    )
    .bind(&dm_id)
    .bind(&alice_id)
    .bind(&bob_id)
    .execute(&pool)
    .await
    .unwrap();
    let mut bob = ws_connect(&base, &bob_token).await;
    send_json(&mut bob, &json!({"type": "join_dm", "dmChannelId": dm_id})).await;
    drain_messages(&mut bob).await;

    for (token, ciphertext) in [(&charlie_token, "snoop"), (&alice_token, "encrypted-hello")] {
        let mut ws = ws_connect(&base, token).await;
        send_json(
            &mut ws,
            &json!({"type": "send_dm", "dmChannelId": dm_id, "ciphertext": ciphertext, "mlsEpoch": 0}),
        )
        .await;
        drain_messages(&mut ws).await;
    }

    let stored: Vec<String> =
        sqlx::query_scalar("SELECT ciphertext FROM dm_messages WHERE dm_channel_id = ?")
            .bind(&dm_id)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(stored, ["encrypted-hello"]);
    let heard: Vec<_> = drain_messages(&mut bob)
        .await
        .into_iter()
        .filter(|m| m["type"] == "dm_message")
        .map(|m| m["message"]["ciphertext"].clone())
        .collect();
    assert_eq!(heard, [json!("encrypted-hello")]);
}

#[tokio::test]
async fn activity_and_status_reach_everyone() {
    let (base, pool) = start_server().await;
    let (_, token1) = common::create_test_user(&pool, "alice").await;
    let (_, token2) = common::create_test_user(&pool, "bob").await;
    let mut ws1 = ws_connect(&base, &token1).await;
    let mut ws2 = ws_connect(&base, &token2).await;
    drain_messages(&mut ws1).await;
    drain_messages(&mut ws2).await;

    send_json(
        &mut ws1,
        &json!({"type": "update_activity", "activity": {"name": "Spotify", "activityType": "listening", "artist": "Artist"}}),
    )
    .await;
    send_json(&mut ws1, &json!({"type": "update_status", "status": "dnd"})).await;
    // Others see an invisible user as offline.
    send_json(
        &mut ws1,
        &json!({"type": "update_status", "status": "invisible"}),
    )
    .await;

    let msgs = drain_messages(&mut ws2).await;
    assert!(msgs
        .iter()
        .any(|m| m["type"] == "activity_update" && m["activity"]["name"] == "Spotify"));
    let statuses: Vec<_> = msgs
        .iter()
        .filter(|m| m["type"] == "presence")
        .map(|m| m["status"].clone())
        .collect();
    assert_eq!(statuses, [json!("dnd"), json!("offline")]);
}
