//! Knocks, invites and moves reach the people they are for.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// The owner's server with a room of theirs, and a member. `owner` and `member` are an id and a
/// token.
struct Room {
    base: String,
    pool: SqlitePool,
    server_id: String,
    room_id: String,
    owner: (String, String),
    member: (String, String),
}

async fn room() -> Room {
    let (base, pool) = start_server().await;
    let owner = common::create_test_user(&pool, "owner").await;
    let member = common::create_test_user(&pool, "member").await;
    let server_id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    common::add_member(&pool, &member.0, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "VIP", &owner.0).await;
    Room {
        base,
        pool,
        server_id,
        room_id,
        owner,
        member,
    }
}

impl Room {
    async fn post(&self, action: &str, token: &str, body: Value) -> u16 {
        reqwest::Client::new()
            .post(format!(
                "{}/api/servers/{}/rooms/{}/{action}",
                self.base, self.server_id, self.room_id
            ))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    async fn connect(&self, token: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        drain_messages(&mut ws).await;
        ws
    }

    async fn lock(&self) {
        sqlx::query("UPDATE channels SET is_locked = 1 WHERE id = ?")
            .bind(&self.room_id)
            .execute(&self.pool)
            .await
            .unwrap();
    }
}

fn has(events: &[Value], kind: &str, room_id: &str) -> bool {
    events.iter().any(|m| {
        m["type"] == kind && (m["channelId"] == room_id || m["targetChannelId"] == room_id)
    })
}

#[tokio::test]
async fn only_the_rooms_runner_or_an_admin_lets_a_knocker_in() {
    let r = room().await;
    let (knocker_id, knocker_token) = common::create_test_user(&r.pool, "knocker").await;
    common::add_member(&r.pool, &knocker_id, &r.server_id, "member").await;
    let mut knocker = r.connect(&knocker_token).await;
    let body = json!({ "userId": knocker_id });

    assert_eq!(r.post("accept-knock", &r.member.1, body.clone()).await, 403);
    assert_eq!(r.post("accept-knock", &r.owner.1, body).await, 204);
    assert!(has(
        &drain_messages(&mut knocker).await,
        "room_knock_accepted",
        &r.room_id
    ));
}

#[tokio::test]
async fn invites_go_to_members_of_the_server() {
    let r = room().await;
    let mut member = r.connect(&r.member.1).await;
    let (outsider_id, _) = common::create_test_user(&r.pool, "outsider").await;

    let invite = |user_id: &str| json!({ "userId": user_id });
    assert_eq!(
        r.post("invite", &r.owner.1, invite(&outsider_id)).await,
        400
    );
    assert_eq!(r.post("invite", &r.owner.1, invite(&r.member.0)).await, 204);
    let events = drain_messages(&mut member).await;
    assert!(events.iter().any(|m| m["type"] == "room_invite"
        && m["channelId"] == r.room_id
        && m["channelName"] == "VIP"));
}

#[tokio::test]
async fn force_move_sends_event_to_target() {
    let r = room().await;
    let other = common::create_room(&r.pool, &r.server_id, "Room 2", &r.owner.0).await;
    let mut member = r.connect(&r.member.1).await;
    send_json(
        &mut member,
        &json!({"type": "voice_state_update", "channelId": r.room_id, "action": "join", "e2ee": 1}),
    )
    .await;
    drain_messages(&mut member).await;

    let body = json!({ "userId": r.member.0, "targetChannelId": other });
    assert_eq!(r.post("move", &r.owner.1, body).await, 204);
    let events = drain_messages(&mut member).await;
    assert!(events.iter().any(|m| m["type"] == "room_force_move"
        && m["targetChannelId"] == other
        && m["targetChannelName"] == "Room 2"));
}

#[tokio::test]
async fn knocks_on_a_locked_room_reach_its_runner_and_the_admins() {
    let r = room().await;
    let (admin_id, admin_token) = common::create_test_user(&r.pool, "admin").await;
    common::add_member(&r.pool, &admin_id, &r.server_id, "admin").await;
    let mut owner = r.connect(&r.owner.1).await;
    let mut admin = r.connect(&admin_token).await;
    let mut member = r.connect(&r.member.1).await;
    let knock = json!({"type": "room_knock", "channelId": r.room_id});

    // An unlocked room needs no knock.
    send_json(&mut member, &knock).await;
    assert!(!has(
        &drain_messages(&mut owner).await,
        "room_knock",
        &r.room_id
    ));

    r.lock().await;
    send_json(&mut member, &knock).await;
    for ws in [&mut owner, &mut admin] {
        let events = drain_messages(ws).await;
        assert!(events.iter().any(|m| m["type"] == "room_knock"
            && m["channelId"] == r.room_id
            && m["userId"] == r.member.0));
    }
}
