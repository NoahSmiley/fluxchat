//! Admins remove members: who may remove whom, and what a removal takes away (the membership,
//! a place in a room, and the gateway's subscriptions to the server's channels). Leaving takes
//! the same away.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

type User = (String, String);

/// A server owned by "owner", with two admins and two members.
struct Server {
    base: String,
    pool: SqlitePool,
    id: String,
    general: String,
    owner: User,
    admin: User,
    admin2: User,
    member: User,
    member2: User,
}

async fn server() -> Server {
    let (base, pool) = start_server().await;
    let owner = common::create_test_user(&pool, "owner").await;
    let id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    let mut others = Vec::new();
    for (name, role) in [
        ("admin", "admin"),
        ("admin2", "admin"),
        ("member", "member"),
        ("member2", "member"),
    ] {
        let user = common::create_test_user(&pool, name).await;
        common::add_member(&pool, &user.0, &id, role).await;
        others.push(user);
    }
    let general = sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ?")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let [admin, admin2, member, member2] = others.try_into().unwrap();
    Server {
        base,
        pool,
        id,
        general,
        owner,
        admin,
        admin2,
        member,
        member2,
    }
}

impl Server {
    /// `token`'s user removes `user_id`: the status code.
    async fn remove(&self, token: &str, user_id: &str) -> u16 {
        reqwest::Client::new()
            .delete(format!(
                "{}/api/servers/{}/members/{user_id}",
                self.base, self.id
            ))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    async fn role(&self, user_id: &str) -> Option<String> {
        sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ? AND server_id = ?")
            .bind(user_id)
            .bind(&self.id)
            .fetch_optional(&self.pool)
            .await
            .unwrap()
    }

    /// A connection subscribed to #general, with what it heard so far drained.
    async fn listen(&self, token: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        send_json(
            &mut ws,
            &json!({"type": "join_channel", "channelId": self.general}),
        )
        .await;
        drain_messages(&mut ws).await;
        ws
    }

    async fn say(&self, ws: &mut WsStream, text: &str) {
        send_json(
            ws,
            &json!({"type": "send_message", "channelId": self.general, "content": text}),
        )
        .await;
    }
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|m| m["type"] == kind).collect()
}

/// The texts of the channel messages among `events`.
fn said(events: &[Value]) -> Vec<&str> {
    of_type(events, "message")
        .iter()
        .filter_map(|m| m["message"]["content"].as_str())
        .collect()
}

#[tokio::test]
async fn the_owner_removes_anyone_but_themselves() {
    let s = server().await;
    assert_eq!(s.remove(&s.owner.1, &s.owner.0).await, 400);
    assert_eq!(s.remove(&s.owner.1, &s.admin.0).await, 204);
    assert_eq!(s.remove(&s.owner.1, &s.member.0).await, 204);
    assert_eq!(s.role(&s.admin.0).await, None);
    assert_eq!(s.role(&s.member.0).await, None);
    assert_eq!(s.role(&s.owner.0).await.as_deref(), Some("owner"));
    // Someone who is no longer there can't be removed again.
    assert_eq!(s.remove(&s.owner.1, &s.member.0).await, 404);
}

#[tokio::test]
async fn admins_remove_members_but_not_admins_or_the_owner() {
    let s = server().await;
    assert_eq!(s.remove(&s.admin.1, &s.owner.0).await, 403);
    assert_eq!(s.remove(&s.admin.1, &s.admin2.0).await, 403);
    assert_eq!(s.remove(&s.admin.1, &s.admin.0).await, 400);
    assert_eq!(s.remove(&s.member.1, &s.member2.0).await, 403);
    let (_, outsider) = common::create_test_user(&s.pool, "outsider").await;
    assert_eq!(s.remove(&outsider, &s.member2.0).await, 403);

    assert_eq!(s.remove(&s.admin.1, &s.member.0).await, 204);
    assert_eq!(s.role(&s.member.0).await, None);
    for kept in [&s.owner, &s.admin, &s.admin2, &s.member2] {
        assert!(s.role(&kept.0).await.is_some(), "{}", kept.0);
    }
}

/// A removed member's open connection hears that they left and nothing more from the server's
/// channels, and can't subscribe to them again; the others hear that they left too.
#[tokio::test]
async fn a_removed_member_stops_hearing_the_servers_channels() {
    let s = server().await;
    let mut owner = s.listen(&s.owner.1).await;
    let mut member = s.listen(&s.member.1).await;
    s.say(&mut owner, "before").await;
    assert_eq!(said(&drain_messages(&mut member).await), ["before"]);

    assert_eq!(s.remove(&s.owner.1, &s.member.0).await, 204);
    for ws in [&mut member, &mut owner] {
        let left: Vec<_> = of_type(&drain_messages(ws).await, "member_left")
            .iter()
            .map(|m| (m["serverId"].clone(), m["userId"].clone()))
            .collect();
        assert_eq!(left, [(json!(s.id), json!(s.member.0))]);
    }

    s.say(&mut owner, "after").await;
    assert_eq!(said(&drain_messages(&mut owner).await), ["after"]);
    assert!(said(&drain_messages(&mut member).await).is_empty());

    send_json(
        &mut member,
        &json!({"type": "join_channel", "channelId": s.general}),
    )
    .await;
    drain_messages(&mut member).await;
    s.say(&mut owner, "still after").await;
    assert!(said(&drain_messages(&mut member).await).is_empty());
}

/// A removal takes the member out of the room they are in, as a leave would, and they can't
/// join one again.
#[tokio::test]
async fn a_removed_member_is_taken_out_of_their_room() {
    let s = server().await;
    let lounge = common::create_voice_channel(&s.pool, &s.id, "Lounge").await;
    let join =
        json!({"type": "voice_state_update", "channelId": lounge, "action": "join", "e2ee": 1});
    let mut owner = ws_connect(&s.base, &s.owner.1).await;
    let mut member = ws_connect(&s.base, &s.member.1).await;
    send_json(&mut member, &join).await;
    let heard = drain_messages(&mut owner).await;
    assert!(of_type(&heard, "voice_state")
        .iter()
        .any(|m| m["channelId"] == lounge && m["participants"][0]["userId"] == s.member.0));

    assert_eq!(s.remove(&s.owner.1, &s.member.0).await, 204);
    let heard = drain_messages(&mut owner).await;
    assert!(of_type(&heard, "voice_join_leave")
        .iter()
        .any(|m| m["action"] == "leave" && m["userId"] == s.member.0 && m["channelId"] == lounge));
    let last = of_type(&heard, "voice_state")
        .into_iter()
        .rfind(|m| m["channelId"] == lounge)
        .expect("the room's new occupancy");
    assert_eq!(last["participants"], json!([]));

    drain_messages(&mut member).await;
    send_json(&mut member, &join).await;
    assert!(of_type(&drain_messages(&mut owner).await, "voice_state").is_empty());
}

/// Leaving takes the same away: the channels' messages stop at once.
#[tokio::test]
async fn a_member_who_leaves_stops_hearing_the_servers_channels() {
    let s = server().await;
    let mut owner = s.listen(&s.owner.1).await;
    let mut member = s.listen(&s.member.1).await;

    let left = reqwest::Client::new()
        .delete(format!("{}/api/servers/{}/members/me", s.base, s.id))
        .bearer_auth(&s.member.1)
        .send()
        .await
        .unwrap();
    assert_eq!(left.status(), 204);
    assert_eq!(
        of_type(&drain_messages(&mut member).await, "member_left").len(),
        1
    );

    s.say(&mut owner, "after").await;
    assert_eq!(said(&drain_messages(&mut owner).await), ["after"]);
    assert!(said(&drain_messages(&mut member).await).is_empty());
}

/// There are no invites, and signing in again doesn't bring an account back into the server:
/// what the Members and Overview pages tell people.
#[tokio::test]
async fn signing_in_again_does_not_bring_a_removed_member_back() {
    let s = server().await;
    assert_eq!(s.remove(&s.owner.1, &s.member.0).await, 204);
    let signed_in = reqwest::Client::new()
        .post(format!("{}/api/auth/test-signup", s.base))
        .json(&json!({"email": "member@test.com", "username": "member"}))
        .send()
        .await
        .unwrap();
    assert_eq!(signed_in.status(), 200);
    assert_eq!(s.role(&s.member.0).await, None);
}
