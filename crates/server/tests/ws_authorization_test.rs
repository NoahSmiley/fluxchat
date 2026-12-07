//! Gateway events may only touch servers the sender belongs to.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect};
use futures::StreamExt;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

struct World {
    base: String,
    pool: sqlx::SqlitePool,
    server_id: String,
    channel_id: String,
    member_id: String,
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
        server_id,
        channel_id,
        member_id,
        member_token,
        outsider_token,
    }
}

/// The member's connection, subscribed to the channel, with what connecting sent read.
async fn member_in_channel(w: &World) -> common::ws_helpers::WsStream {
    let mut member = ws_connect(&w.base, &w.member_token).await;
    send_json(
        &mut member,
        &json!({"type": "join_channel", "channelId": w.channel_id}),
    )
    .await;
    drain_messages(&mut member).await;
    member
}

#[tokio::test]
async fn outsiders_cannot_subscribe_to_a_dm() {
    let w = world().await;
    let (friend_id, friend_token) = common::create_test_user(&w.pool, "friend").await;
    let dm_id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(&dm_id)
        .bind(&w.member_id)
        .bind(&friend_id)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&w.pool)
        .await
        .unwrap();

    let mut friend = ws_connect(&w.base, &friend_token).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    for ws in [&mut friend, &mut outsider] {
        send_json(ws, &json!({"type": "join_dm", "dmChannelId": dm_id})).await;
        drain_messages(ws).await;
    }
    let mut member = ws_connect(&w.base, &w.member_token).await;
    drain_messages(&mut member).await;
    send_json(
        &mut member,
        &json!({"type": "send_dm", "dmChannelId": dm_id, "ciphertext": "sealed", "mlsEpoch": 0}),
    )
    .await;

    assert!(drain_messages(&mut friend)
        .await
        .iter()
        .any(|m| m["type"] == "dm_message"));
    assert!(!drain_messages(&mut outsider)
        .await
        .iter()
        .any(|m| m["type"] == "dm_message"));
}

#[tokio::test]
async fn outsiders_cannot_type_in_a_channel() {
    let w = world().await;
    let mut member = member_in_channel(&w).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut outsider,
        &json!({"type": "typing_start", "channelId": w.channel_id}),
    )
    .await;

    assert!(!drain_messages(&mut member)
        .await
        .iter()
        .any(|m| m["type"] == "typing"));
}

#[tokio::test]
async fn outsiders_cannot_react_in_a_channel() {
    let w = world().await;
    let message_id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'hi', ?)",
    )
    .bind(&message_id)
    .bind(&w.channel_id)
    .bind(&w.member_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&w.pool)
    .await
    .unwrap();
    let mut member = member_in_channel(&w).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut outsider,
        &json!({"type": "add_reaction", "messageId": message_id, "emoji": "👎"}),
    )
    .await;

    assert!(drain_messages(&mut outsider)
        .await
        .iter()
        .any(|m| m["type"] == "error" && m["message"] == "Not a member of this server"));
    assert!(!drain_messages(&mut member)
        .await
        .iter()
        .any(|m| m["type"] == "reaction_add"));
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reactions")
        .fetch_one(&w.pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}

#[tokio::test]
async fn outsiders_cannot_knock_on_a_room() {
    let w = world().await;
    let room_id = common::create_room(&w.pool, &w.server_id, "Quiet", &w.member_id).await;
    sqlx::query("UPDATE channels SET is_locked = 1 WHERE id = ?")
        .bind(&room_id)
        .execute(&w.pool)
        .await
        .unwrap();
    let mut member = ws_connect(&w.base, &w.member_token).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    drain_messages(&mut member).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut outsider,
        &json!({"type": "room_knock", "channelId": room_id}),
    )
    .await;

    assert!(!drain_messages(&mut member)
        .await
        .iter()
        .any(|m| m["type"] == "room_knock"));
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

/// Nor may they join a call of the server, or steer its music.
#[tokio::test]
async fn outsiders_cannot_join_a_call_or_play_its_music() {
    let w = world().await;
    let voice = common::create_voice_channel(&w.pool, &w.server_id, "Lounge").await;
    let mut member = ws_connect(&w.base, &w.member_token).await;
    let mut outsider = ws_connect(&w.base, &w.outsider_token).await;
    drain_messages(&mut member).await;
    drain_messages(&mut outsider).await;

    send_json(
        &mut outsider,
        &json!({"type": "voice_state_update", "channelId": voice, "action": "join", "e2ee": 1}),
    )
    .await;
    drain_messages(&mut outsider).await;
    let http = reqwest::Client::new();
    let control = http
        .post(format!("{}/api/music/rooms/{voice}/control", w.base))
        .bearer_auth(&w.outsider_token)
        .json(&json!({"action": "pause"}))
        .send()
        .await
        .unwrap();
    assert_eq!(control.status(), 403);
    let add = http
        .post(format!("{}/api/music/rooms/{voice}/queue", w.base))
        .bearer_auth(&w.outsider_token)
        .json(&json!({"source": "youtube", "id": "gAjR4_CbPpQ"}))
        .send()
        .await
        .unwrap();
    assert_eq!(add.status(), 403);

    let heard = drain_messages(&mut member).await;
    assert!(
        !heard
            .iter()
            .any(|m| m["type"] == "voice_state" || m["type"] == "music_state"),
        "{heard:?}"
    );
}

/// Without a valid session the gateway closes the socket at once, telling it nothing.
#[tokio::test]
async fn connections_without_a_session_are_closed() {
    let w = world().await;
    let expired = flux_server::auth::create_session(&w.pool, &w.member_id)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "session" SET expiresAt = '2000-01-01T00:00:00+00:00' WHERE token = ?"#)
        .bind(&expired)
        .execute(&w.pool)
        .await
        .unwrap();
    for token in ["", "not-a-session", expired.as_str()] {
        let url = format!(
            "{}/gateway?token={token}",
            w.base.replace("http://", "ws://")
        );
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        match tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await {
            Ok(Some(Ok(Message::Close(_))) | Some(Err(_)) | None) => {}
            other => panic!("{token:?}: {other:?}"),
        }
    }
}

/// A session signed out while its connection was still being set up (after the sign-in check,
/// before the gateway knew the session) was missed by the sign-out; the connection closes itself.
#[tokio::test]
async fn a_connection_whose_session_went_before_it_registered_closes() {
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), common::test_config());
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let gone = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    sqlx::query(r#"DELETE FROM "session" WHERE token = ?"#)
        .bind(&gone)
        .execute(&pool)
        .await
        .unwrap();
    let (live_outbox, _live) = flux_server::ws::gateway::Outbox::new(16);
    let (gone_outbox, _gone) = flux_server::ws::gateway::Outbox::new(16);
    flux_server::ws::handler::close_if_signed_out(&state, &alice, &live_outbox).await;
    flux_server::ws::handler::close_if_signed_out(&state, &gone, &gone_outbox).await;
    assert_eq!((live_outbox.revoked(), gone_outbox.revoked()), (false, true));
}
