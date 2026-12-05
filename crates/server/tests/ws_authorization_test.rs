//! Gateway events may only touch servers the sender belongs to.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect};
use serde_json::json;

struct World {
    base: String,
    pool: sqlx::SqlitePool,
    channel_id: String,
    member_token: String,
    outsider_token: String,
}

/// A server with one member, plus an outsider who belongs to a server of their own.
async fn world() -> World {
    let (base, pool) = start_server().await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;
    let (outsider_id, outsider_token) = common::create_test_user(&pool, "outsider").await;
    let server_id = common::create_test_server(&pool, &member_id, "Home").await;
    common::create_test_server(&pool, &outsider_id, "Elsewhere").await;
    let channel_id = common::create_text_channel(&pool, &server_id, "private").await;
    World {
        base,
        pool,
        channel_id,
        member_token,
        outsider_token,
    }
}

#[tokio::test]
async fn outsiders_cannot_subscribe_to_a_channel() {
    let w = world().await;
    let mut member = ws_connect(&w.base, &w.member_token).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    send_json(
        &mut member,
        &json!({"type": "join_channel", "channelId": w.channel_id}),
    )
    .await;
    send_json(
        &mut outsider,
        &json!({"type": "join_channel", "channelId": w.channel_id}),
    )
    .await;
    drain_messages(&mut member).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut member,
        &json!({"type": "send_message", "channelId": w.channel_id, "content": "secret"}),
    )
    .await;

    assert!(drain_messages(&mut member)
        .await
        .iter()
        .any(|m| m["type"] == "message"));
    assert!(!drain_messages(&mut outsider)
        .await
        .iter()
        .any(|m| m["type"] == "message"));
}

#[tokio::test]
async fn outsiders_cannot_post_to_a_channel() {
    let w = world().await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut outsider,
        &json!({"type": "send_message", "channelId": w.channel_id, "content": "spam"}),
    )
    .await;

    let errors: Vec<_> = drain_messages(&mut outsider)
        .await
        .into_iter()
        .filter(|m| m["type"] == "error")
        .collect();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["message"], "Not a member of this server");
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages")
        .fetch_one(&w.pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}
