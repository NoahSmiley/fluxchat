//! Servers, their channels and their members over the REST API.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// A server owned by "owner", with its #general: the owner's token and the server's id.
async fn setup() -> (TestServer, SqlitePool, String, String) {
    let (server, pool) = common::setup().await;
    let (owner_id, token) = common::create_test_user(&pool, "owner").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    (server, pool, token, server_id)
}

/// A new member of the server: their id and token.
async fn member(pool: &SqlitePool, server_id: &str) -> (String, String) {
    let (id, token) = common::create_test_user(pool, "member").await;
    common::add_member(pool, &id, server_id, "member").await;
    (id, token)
}

async fn general(pool: &SqlitePool, server_id: &str) -> String {
    sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ? AND name = 'general'")
        .bind(server_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn list_servers_returns_user_servers() {
    let (server, _pool, token, server_id) = setup().await;
    let body: Vec<Value> = server
        .get("/api/servers")
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(body.len(), 1);
    assert_eq!(body[0]["id"], server_id);
    assert_eq!(body[0]["role"], "owner");
}

#[tokio::test]
async fn only_admins_create_channels() {
    let (server, pool, token, server_id) = setup().await;
    let path = format!("/api/servers/{server_id}/channels");
    let res = server
        .post(&path)
        .authorization_bearer(&token)
        .json(&json!({ "name": "new-channel", "type": "text" }))
        .await;
    res.assert_status(StatusCode::CREATED);
    let body: Value = res.json();
    assert_eq!(
        (&body["name"], &body["type"], &body["serverId"]),
        (&json!("new-channel"), &json!("text"), &json!(server_id))
    );

    let (_, member_token) = member(&pool, &server_id).await;
    server
        .post(&path)
        .authorization_bearer(&member_token)
        .json(&json!({ "name": "hacky-channel", "type": "text" }))
        .await
        .assert_status(StatusCode::FORBIDDEN);
}

/// Game channels can no longer be made, but a database may still hold some
/// from early 2026, and they are listed like any other channel.
#[tokio::test]
async fn game_channels_cannot_be_created_but_old_ones_are_listed() {
    let (server, pool, token, server_id) = setup().await;
    let path = format!("/api/servers/{server_id}/channels");
    server
        .post(&path)
        .authorization_bearer(&token)
        .json(&json!({ "name": "minecraft", "type": "game" }))
        .await
        .assert_status(StatusCode::BAD_REQUEST);

    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, created_at) VALUES ('g1', ?, 'minecraft', 'game', '')",
    )
    .bind(&server_id)
    .execute(&pool)
    .await
    .unwrap();
    let channels: Vec<Value> = server.get(&path).authorization_bearer(&token).await.json();
    assert!(channels
        .iter()
        .any(|c| c["id"] == "g1" && c["type"] == "game"));
}

#[tokio::test]
async fn channels_are_listed_by_position_renamed_and_deleted() {
    let (server, pool, token, server_id) = setup().await;
    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, position, created_at) VALUES ('c2', ?, 'second', 'text', 1, '')",
    )
    .bind(&server_id)
    .execute(&pool)
    .await
    .unwrap();
    let path = format!("/api/servers/{server_id}/channels");
    let names: Vec<Value> = server
        .get(&path)
        .authorization_bearer(&token)
        .await
        .json::<Vec<Value>>()
        .iter()
        .map(|c| c["name"].clone())
        .collect();
    assert_eq!(names, ["general", "second"]);

    let general = general(&pool, &server_id).await;
    let renamed: Value = server
        .patch(&format!("{path}/{general}"))
        .authorization_bearer(&token)
        .json(&json!({ "name": "renamed" }))
        .await
        .json();
    assert_eq!(renamed["name"], "renamed");

    server
        .delete(&format!("{path}/{general}"))
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels WHERE id = ?")
        .bind(&general)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn members_are_listed_and_may_leave_but_the_owner_may_not() {
    let (server, pool, token, server_id) = setup().await;
    let members: Vec<Value> = server
        .get(&format!("/api/servers/{server_id}/members"))
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(members.len(), 1);
    assert_eq!(
        (&members[0]["username"], &members[0]["role"]),
        (&json!("owner"), &json!("owner"))
    );

    let leave = format!("/api/servers/{server_id}/members/me");
    let (member_id, member_token) = member(&pool, &server_id).await;
    server
        .delete(&leave)
        .authorization_bearer(&member_token)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let role: Option<String> = sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ?")
        .bind(&member_id)
        .fetch_optional(&pool)
        .await
        .unwrap();
    assert_eq!(role, None);
    server
        .delete(&leave)
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn admins_rename_the_server_and_change_roles() {
    let (server, pool, token, server_id) = setup().await;
    let renamed: Value = server
        .patch(&format!("/api/servers/{server_id}"))
        .authorization_bearer(&token)
        .json(&json!({ "name": "Renamed Server" }))
        .await
        .json();
    assert_eq!(renamed["name"], "Renamed Server");

    let (member_id, _) = member(&pool, &server_id).await;
    server
        .patch(&format!("/api/members/{member_id}/role"))
        .authorization_bearer(&token)
        .json(&json!({ "role": "admin" }))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let role: String = sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ?")
        .bind(&member_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(role, "admin");
}

/// Reading a server is for its members, and running it for its admins.
#[tokio::test]
async fn outsiders_and_members_are_kept_to_their_place() {
    let (server, pool, _token, server_id) = setup().await;
    let (member_id, member_token) = member(&pool, &server_id).await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let owner_id: String = sqlx::query_scalar("SELECT owner_id FROM servers")
        .fetch_one(&pool)
        .await
        .unwrap();
    let room = common::create_room(&pool, &server_id, "Room", &owner_id).await;
    let base = format!("/api/servers/{server_id}");
    for (token, request) in [
        (&outsider, server.get(&format!("{base}/members"))),
        (
            &outsider,
            server.get(&format!("{base}/messages/search?q=hi")),
        ),
        (
            &outsider,
            server
                .post(&format!("{base}/rooms/{room}/invite"))
                .json(&json!({ "userId": member_id })),
        ),
        (
            &member_token,
            server.patch(&base).json(&json!({ "name": "Mine" })),
        ),
        (
            &member_token,
            server
                .patch(&format!("/api/members/{member_id}/role"))
                .json(&json!({ "role": "admin" })),
        ),
        (
            &member_token,
            server
                .post(&format!("{base}/rooms/{room}/move"))
                .json(&json!({ "userId": owner_id, "targetChannelId": room })),
        ),
    ] {
        request
            .authorization_bearer(token)
            .await
            .assert_status(StatusCode::FORBIDDEN);
    }
}
