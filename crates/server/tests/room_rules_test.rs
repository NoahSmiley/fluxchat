//! The room rules (docs/ROOMS.md): opening, handing over, and locked rooms.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use std::time::Duration;

async fn settle() {
    tokio::time::sleep(Duration::from_millis(250)).await;
}

async fn join(ws: &mut WsStream, room_id: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    settle().await;
}

async fn leave(ws: &mut WsStream, room_id: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": room_id, "action": "leave"}),
    )
    .await;
    settle().await;
}

async fn open_room(base: &str, token: &str, server_id: &str) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{base}/api/servers/{server_id}/channels"))
        .bearer_auth(token)
        .json(&json!({"name": "Room 9", "type": "voice", "isRoom": true}))
        .send()
        .await
        .unwrap()
}

/// The user ids in the last voice_state for `room_id` among `msgs`.
fn participants(msgs: &[Value], room_id: &str) -> Option<Vec<String>> {
    msgs.iter()
        .rev()
        .find(|m| m["type"] == "voice_state" && m["channelId"] == room_id)
        .map(|m| {
            m["participants"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p["userId"].as_str().unwrap().to_string())
                .collect()
        })
}

#[tokio::test]
async fn you_cannot_open_a_room_while_alone_in_one() {
    let (base, pool) = start_server().await;
    let (alice, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    let room = common::create_room(&pool, &server_id, "Room 1", &alice).await;

    let mut ws = ws_connect(&base, &token).await;
    drain_messages(&mut ws).await;
    join(&mut ws, &room).await;

    let res = open_room(&base, &token, &server_id).await;
    assert_eq!(res.status(), 409);
    let body: Value = res.json().await.unwrap();
    assert!(
        body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("Room 1"),
        "{body}"
    );
}

#[tokio::test]
async fn someone_alone_sends_you_to_them_unless_their_room_is_locked() {
    let (base, pool) = start_server().await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    common::add_member(&pool, &bob, &server_id, "member").await;
    let room = common::create_room(&pool, &server_id, "Room 1", &alice).await;

    let mut ws = ws_connect(&base, &alice_token).await;
    drain_messages(&mut ws).await;
    join(&mut ws, &room).await;

    assert_eq!(open_room(&base, &bob_token, &server_id).await.status(), 409);

    sqlx::query("UPDATE channels SET is_locked = 1 WHERE id = ?")
        .bind(&room)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(open_room(&base, &bob_token, &server_id).await.status(), 201);
}

#[tokio::test]
async fn a_room_with_company_can_be_split_off_from() {
    let (base, pool) = start_server().await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    common::add_member(&pool, &bob, &server_id, "member").await;
    let room = common::create_room(&pool, &server_id, "Room 1", &alice).await;

    let mut ws_a = ws_connect(&base, &alice_token).await;
    let mut ws_b = ws_connect(&base, &bob_token).await;
    join(&mut ws_a, &room).await;
    join(&mut ws_b, &room).await;

    assert_eq!(open_room(&base, &bob_token, &server_id).await.status(), 201);
}

#[tokio::test]
async fn people_are_listed_in_join_order_and_the_room_passes_to_the_longest_present() {
    let (base, pool) = start_server().await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let (cara, cara_token) = common::create_test_user(&pool, "cara").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    common::add_member(&pool, &bob, &server_id, "member").await;
    common::add_member(&pool, &cara, &server_id, "member").await;
    let room = common::create_room(&pool, &server_id, "Room 1", &alice).await;

    let mut ws_a = ws_connect(&base, &alice_token).await;
    let mut ws_b = ws_connect(&base, &bob_token).await;
    let mut ws_c = ws_connect(&base, &cara_token).await;
    join(&mut ws_a, &room).await;
    join(&mut ws_b, &room).await;
    join(&mut ws_c, &room).await;
    let msgs = drain_messages(&mut ws_c).await;
    assert_eq!(
        participants(&msgs, &room).unwrap(),
        vec![alice.clone(), bob.clone(), cara.clone()]
    );

    leave(&mut ws_a, &room).await;
    let msgs = drain_messages(&mut ws_c).await;
    let handed = msgs
        .iter()
        .find(|m| m["type"] == "room_creator_changed")
        .expect("room_creator_changed");
    assert_eq!(handed["channelId"], room);
    assert_eq!(handed["creatorId"], bob);
    let creator: Option<String> =
        sqlx::query_scalar("SELECT creator_id FROM channels WHERE id = ?")
            .bind(&room)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(creator.as_deref(), Some(bob.as_str()));
}

#[tokio::test]
async fn a_locked_room_turns_away_a_join_until_the_knock_is_accepted() {
    let (base, pool) = start_server().await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    let (cara, cara_token) = common::create_test_user(&pool, "cara").await;
    common::add_member(&pool, &bob, &server_id, "member").await;
    common::add_member(&pool, &cara, &server_id, "member").await;
    // Cara runs the room: it lets her in, locked or not.
    let room = common::create_room(&pool, &server_id, "Room 1", &cara).await;
    sqlx::query("UPDATE channels SET is_locked = 1 WHERE id = ?")
        .bind(&room)
        .execute(&pool)
        .await
        .unwrap();

    let mut ws_c = ws_connect(&base, &cara_token).await;
    let mut ws_b = ws_connect(&base, &bob_token).await;
    join(&mut ws_c, &room).await;
    drain_messages(&mut ws_b).await;

    join(&mut ws_b, &room).await;
    let msgs = drain_messages(&mut ws_b).await;
    assert!(
        msgs.iter().any(|m| m["type"] == "error"),
        "bob should be refused: {msgs:?}"
    );
    assert!(
        participants(&msgs, &room).is_none(),
        "bob must not be let in: {msgs:?}"
    );

    let token_res = reqwest::Client::new()
        .post(format!("{base}/api/voice/token"))
        .bearer_auth(&bob_token)
        .json(&json!({"channelId": room}))
        .send()
        .await
        .unwrap();
    assert_eq!(token_res.status(), 403);

    let accepted = reqwest::Client::new()
        .post(format!(
            "{base}/api/servers/{server_id}/rooms/{room}/accept-knock"
        ))
        .bearer_auth(&alice_token)
        .json(&json!({"userId": bob}))
        .send()
        .await
        .unwrap();
    assert_eq!(accepted.status(), 204);

    join(&mut ws_b, &room).await;
    let msgs = drain_messages(&mut ws_b).await;
    assert_eq!(participants(&msgs, &room).unwrap(), vec![cara, bob]);
}

#[tokio::test]
async fn only_people_who_can_get_in_may_invite_to_a_locked_room() {
    let (base, pool) = start_server().await;
    let (alice, _) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let (cara, _) = common::create_test_user(&pool, "cara").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    common::add_member(&pool, &bob, &server_id, "member").await;
    common::add_member(&pool, &cara, &server_id, "member").await;
    let room = common::create_room(&pool, &server_id, "Room 1", &alice).await;
    sqlx::query("UPDATE channels SET is_locked = 1 WHERE id = ?")
        .bind(&room)
        .execute(&pool)
        .await
        .unwrap();

    let res = reqwest::Client::new()
        .post(format!(
            "{base}/api/servers/{server_id}/rooms/{room}/invite"
        ))
        .bearer_auth(&bob_token)
        .json(&json!({"userId": cara}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
}

/// An empty room closes after the cleanup delay (2 s here) and its recheck (5 s), its messages
/// leave the search index, and everyone hears it is gone.
#[tokio::test]
async fn an_empty_room_closes() {
    let (base, pool) = start_server().await;
    let (alice, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &alice, "S").await;
    let room = common::create_room(&pool, &server_id, "Doomed Room", &alice).await;
    // A message in the room, indexed for search as sent messages are.
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES ('m1', ?, ?, 'hi', '')",
    )
    .bind(&room)
    .bind(&alice)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('m1', 'hi')")
        .execute(&pool)
        .await
        .unwrap();

    let mut ws = ws_connect(&base, &token).await;
    join(&mut ws, &room).await;
    leave(&mut ws, &room).await;
    tokio::time::sleep(Duration::from_secs(10)).await;

    let rooms: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels WHERE id = ?")
        .bind(&room)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rooms, 0);
    let indexed: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages_fts")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        indexed, 0,
        "the room's messages should leave the search index"
    );
    let msgs = drain_messages(&mut ws).await;
    assert!(msgs
        .iter()
        .any(|m| m["type"] == "room_deleted" && m["channelId"] == room));
}
