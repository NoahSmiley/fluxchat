//! Everyone hears of a room's opening, locking, unlocking and closing.

mod common;

use common::ws_helpers::{drain_messages, start_server, ws_connect};
use serde_json::{json, Value};

#[tokio::test]
async fn room_changes_are_broadcast() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice_id, "TestServer").await;
    common::add_member(&pool, &bob_id, &server_id, "member").await;
    let mut observer = ws_connect(&base, &bob).await;
    drain_messages(&mut observer).await;
    let client = reqwest::Client::new();
    let channels = format!("{base}/api/servers/{server_id}/channels");

    let room: Value = client
        .post(&channels)
        .bearer_auth(&alice)
        .json(&json!({ "name": "New Room", "type": "voice", "isRoom": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let room_id = room["id"].as_str().unwrap();
    let events = drain_messages(&mut observer).await;
    assert!(events
        .iter()
        .any(|m| m["type"] == "room_created" && m["channel"]["name"] == "New Room"));

    let room_path = format!("{channels}/{room_id}");
    for locked in [true, false] {
        let res = client
            .patch(&room_path)
            .bearer_auth(&alice)
            .json(&json!({ "isLocked": locked }))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let events = drain_messages(&mut observer).await;
        assert!(events.iter().any(|m| m["type"] == "room_lock_toggled"
            && m["channelId"] == room_id
            && m["isLocked"] == locked));
    }

    let res = client
        .delete(&room_path)
        .bearer_auth(&alice)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 204);
    let events = drain_messages(&mut observer).await;
    assert!(events
        .iter()
        .any(|m| m["type"] == "room_deleted" && m["channelId"] == room_id));
}
