mod common;

use common::setup;

use axum::http::StatusCode;
use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::json;

// ── Room Update/Lock Tests (5) ──

#[tokio::test]
async fn update_room_lock_as_creator() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, creator_token) = common::create_test_user(&pool, "creator").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "My Room", &creator_id).await;

    let res = server
        .patch(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&creator_token)
        .json(&json!({ "isLocked": true }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["isLocked"], 1);
}

#[tokio::test]
async fn update_room_lock_as_admin() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, _) = common::create_test_user(&pool, "creator").await;
    let (admin_id, admin_token) = common::create_test_user(&pool, "admin").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    common::add_member(&pool, &admin_id, &server_id, "admin").await;
    let room_id = common::create_room(&pool, &server_id, "Their Room", &creator_id).await;

    let res = server
        .patch(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&admin_token)
        .json(&json!({ "isLocked": true }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["isLocked"], 1);
}

#[tokio::test]
async fn update_room_lock_as_member_returns_403() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, _) = common::create_test_user(&pool, "creator").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "Their Room", &creator_id).await;

    let res = server
        .patch(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&member_token)
        .json(&json!({ "isLocked": true }))
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn update_room_rename_as_creator() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, creator_token) = common::create_test_user(&pool, "creator").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "old-name", &creator_id).await;

    let res = server
        .patch(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&creator_token)
        .json(&json!({ "name": "new-name" }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["name"], "new-name");
}

#[tokio::test]
async fn update_room_rename_as_member_returns_403() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, _) = common::create_test_user(&pool, "creator").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "their-room", &creator_id).await;

    let res = server
        .patch(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&member_token)
        .json(&json!({ "name": "hijacked" }))
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
}

// ── Room Deletion Tests (3) ──

#[tokio::test]
async fn delete_empty_room_as_creator() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let room_id = common::create_room(&pool, &server_id, "Temp Room", &user_id).await;

    let res = server
        .delete(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status(StatusCode::NO_CONTENT);

    // Verify room is gone from DB
    let count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM channels WHERE id = ?")
        .bind(&room_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0, "Room should be deleted from database");
}

/// Joins `room_id` over the gateway and returns a fresh observer's view of the room's
/// voice participants (from the initial `voice_state` events sent on connect).
async fn occupy_room(base: &str, token: &str, room_id: &str) -> WsStream {
    let mut ws = ws_connect(base, token).await;
    drain_messages(&mut ws).await;
    send_json(
        &mut ws,
        &json!({ "type": "voice_state_update", "channelId": room_id, "action": "join", "e2ee": 1 }),
    )
    .await;
    drain_messages(&mut ws).await;
    ws
}

async fn room_participant_count(base: &str, token: &str, room_id: &str) -> usize {
    let mut observer = ws_connect(base, token).await;
    drain_messages(&mut observer)
        .await
        .iter()
        .find(|m| m["type"] == "voice_state" && m["channelId"] == room_id)
        .map_or(0, |m| m["participants"].as_array().map_or(0, Vec::len))
}

#[tokio::test]
async fn delete_occupied_room_clears_its_participants() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    let room_id = common::create_room(&pool, &server_id, "Active Room", &user_id).await;

    let _ws = occupy_room(&base, &token, &room_id).await;
    assert_eq!(room_participant_count(&base, &token, &room_id).await, 1);

    let res = reqwest::Client::new()
        .delete(format!("{base}/api/servers/{server_id}/channels/{room_id}"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();

    assert_eq!(res.status(), 204);
    assert_eq!(room_participant_count(&base, &token, &room_id).await, 0);
}

#[tokio::test]
async fn rejected_room_delete_leaves_participants_alone() {
    let (base, pool) = start_server().await;
    let (owner_id, owner_token) = common::create_test_user(&pool, "owner").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "Owner Room", &owner_id).await;

    let _ws = occupy_room(&base, &owner_token, &room_id).await;

    let res = reqwest::Client::new()
        .delete(format!("{base}/api/servers/{server_id}/channels/{room_id}"))
        .bearer_auth(&member_token)
        .send()
        .await
        .unwrap();

    assert_eq!(res.status(), 403);
    assert_eq!(
        room_participant_count(&base, &owner_token, &room_id).await,
        1
    );
}

#[tokio::test]
async fn delete_room_as_member_returns_403() {
    let (server, pool) = setup().await;

    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (creator_id, _) = common::create_test_user(&pool, "creator").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &creator_id, &server_id, "member").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let room_id = common::create_room(&pool, &server_id, "Not Yours", &creator_id).await;

    let res = server
        .delete(&format!("/api/servers/{}/channels/{}", server_id, room_id))
        .authorization_bearer(&member_token)
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
}

/// A room's creator manages it only while they belong to its server: after leaving, they can't
/// rename it (and read it back), lock it, let people in or delete it.
#[tokio::test]
async fn a_creator_who_left_the_server_no_longer_manages_their_room() {
    let (server, pool) = setup().await;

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
