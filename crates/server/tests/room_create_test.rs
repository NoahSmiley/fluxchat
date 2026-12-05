mod common;

use axum::http::StatusCode;
use serde_json::{json, Value};

/// Any member opens a room: always a voice channel at the top level, unlocked, run by them.
#[tokio::test]
async fn members_open_rooms() {
    let (server, pool) = common::setup().await;
    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let path = format!("/api/servers/{server_id}/channels");

    let res = server
        .post(&path)
        .authorization_bearer(&member_token)
        .json(&json!({
            "name": "Chill Room",
            "type": "text",
            "isRoom": true,
            "parentId": "some-fake-parent-id"
        }))
        .await;
    res.assert_status(StatusCode::CREATED);
    let body: Value = res.json();
    assert_eq!(body["isRoom"], 1);
    assert_eq!(body["type"], "voice");
    assert_eq!(body["creatorId"], member_id);
    assert_eq!(body["name"], "Chill Room");
    assert!(body["parentId"].is_null());
    assert_eq!(body["isLocked"], 0);

    for (token, name, status) in [
        (&outsider, "Sneaky Room", StatusCode::FORBIDDEN),
        (&member_token, "", StatusCode::BAD_REQUEST),
        (&member_token, &"a".repeat(65), StatusCode::BAD_REQUEST),
    ] {
        server
            .post(&path)
            .authorization_bearer(token)
            .json(&json!({ "name": name, "type": "voice", "isRoom": true }))
            .await
            .assert_status(status);
    }
}
