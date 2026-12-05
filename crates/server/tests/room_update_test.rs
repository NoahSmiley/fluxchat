mod common;

use axum::http::StatusCode;
use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};

/// A room's runner and the admins manage it; other members don't.
#[tokio::test]
async fn the_runner_and_admins_rename_lock_and_delete_a_room() {
    let (server, pool) = common::setup().await;
    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    let mut tokens = Vec::new();
    for (name, role) in [
        ("creator", "member"),
        ("admin", "admin"),
        ("member", "member"),
    ] {
        let (id, token) = common::create_test_user(&pool, name).await;
        common::add_member(&pool, &id, &server_id, role).await;
        tokens.push((id, token));
    }
    let [(creator_id, creator), (_, admin), (_, member)] = &tokens[..] else {
        unreachable!()
    };
    let room_id = common::create_room(&pool, &server_id, "their-room", creator_id).await;
    let room = format!("/api/servers/{server_id}/channels/{room_id}");

    for (token, body, field, value) in [
        (creator, json!({ "isLocked": true }), "isLocked", json!(1)),
        (admin, json!({ "isLocked": false }), "isLocked", json!(0)),
        (
            creator,
            json!({ "name": "new-name" }),
            "name",
            json!("new-name"),
        ),
    ] {
        let res = server
            .patch(&room)
            .authorization_bearer(token)
            .json(&body)
            .await;
        res.assert_status_ok();
        assert_eq!(res.json::<Value>()[field], value);
    }
    for body in [json!({ "isLocked": true }), json!({ "name": "hijacked" })] {
        server
            .patch(&room)
            .authorization_bearer(member)
            .json(&body)
            .await
            .assert_status(StatusCode::FORBIDDEN);
    }

    server
        .delete(&room)
        .authorization_bearer(member)
        .await
        .assert_status(StatusCode::FORBIDDEN);
    server
        .delete(&room)
        .authorization_bearer(creator)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels WHERE id = ?")
        .bind(&room_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

/// Joins `room_id` over the gateway; the connection stays in the call while it lives.
async fn occupy_room(base: &str, token: &str, room_id: &str) -> WsStream {
    let mut ws = ws_connect(base, token).await;
    send_json(
        &mut ws,
        &json!({ "type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1 }),
    )
    .await;
    drain_messages(&mut ws).await;
    ws
}

/// How many are in the room, as someone connecting now is told.
async fn room_participant_count(base: &str, token: &str, room_id: &str) -> usize {
    let mut observer = ws_connect(base, token).await;
    drain_messages(&mut observer)
        .await
        .iter()
        .find(|m| m["type"] == "voice_state" && m["channelId"] == room_id)
        .map_or(0, |m| m["participants"].as_array().map_or(0, Vec::len))
}

/// Deleting an occupied room empties its call; a refused delete leaves it alone.
#[tokio::test]
async fn deleting_an_occupied_room_clears_its_participants() {
    let (base, pool) = start_server().await;
    let (owner_id, owner) = common::create_test_user(&pool, "owner").await;
    let (member_id, member) = common::create_test_user(&pool, "member").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "Owner Room", &owner_id).await;
    let _ws = occupy_room(&base, &owner, &room_id).await;
    let delete = |token: &str| {
        reqwest::Client::new()
            .delete(format!("{base}/api/servers/{server_id}/channels/{room_id}"))
            .bearer_auth(token)
            .send()
    };

    assert_eq!(delete(&member).await.unwrap().status(), 403);
    assert_eq!(room_participant_count(&base, &owner, &room_id).await, 1);
    assert_eq!(delete(&owner).await.unwrap().status(), 204);
    assert_eq!(room_participant_count(&base, &owner, &room_id).await, 0);
}

/// A room's creator manages it only while they belong to its server: after leaving, they can't
/// rename it (and read it back), lock it, let people in or delete it.
#[tokio::test]
async fn a_creator_who_left_the_server_no_longer_manages_their_room() {
    let (server, pool) = common::setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, creator_token) = common::create_test_user(&pool, "creator").await;
    let (guest_id, _) = common::create_test_user(&pool, "guest").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    common::add_member(&pool, &guest_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "Mine", &creator_id).await;

    server
        .delete(&format!("/api/servers/{server_id}/members/me"))
        .authorization_bearer(&creator_token)
        .await
        .assert_status(StatusCode::NO_CONTENT);

    let room = format!("/api/servers/{server_id}/channels/{room_id}");
    server
        .patch(&room)
        .authorization_bearer(&creator_token)
        .json(&json!({ "name": "renamed", "isLocked": true }))
        .await
        .assert_status(StatusCode::FORBIDDEN);
    server
        .post(&format!(
            "/api/servers/{server_id}/rooms/{room_id}/accept-knock"
        ))
        .authorization_bearer(&creator_token)
        .json(&json!({ "userId": guest_id }))
        .await
        .assert_status(StatusCode::FORBIDDEN);
    server
        .delete(&room)
        .authorization_bearer(&creator_token)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    let (name, is_locked): (String, i64) =
        sqlx::query_as("SELECT name, is_locked FROM channels WHERE id = ?")
            .bind(&room_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((name.as_str(), is_locked), ("Mine", 0));
}
