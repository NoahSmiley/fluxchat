//! Who is in which call, as everyone connected hears it.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};

/// Joins or leaves a call, and takes what that connection hears back out of the way.
async fn voice(ws: &mut WsStream, action: &str, channel_id: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": channel_id, "action": action, "e2ee": 1}),
    )
    .await;
    drain_messages(ws).await;
}

/// The participants in each voice_state for `channel_id` among the events, in order.
fn states(events: &[Value], channel_id: &str) -> Vec<Vec<String>> {
    events
        .iter()
        .filter(|m| m["type"] == "voice_state" && m["channelId"] == channel_id)
        .map(|m| {
            let participants = m["participants"].as_array().unwrap();
            participants
                .iter()
                .map(|p| p["username"].as_str().unwrap().to_string())
                .collect()
        })
        .collect()
}

#[tokio::test]
async fn joins_moves_and_leaves_are_broadcast() {
    let (base, pool) = start_server().await;
    let (alice_id, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice_id, "TestServer").await;
    common::add_member(&pool, &bob_id, &server_id, "member").await;
    let lounge = common::create_voice_channel(&pool, &server_id, "Lounge").await;
    let room = common::create_room(&pool, &server_id, "Room", &alice_id).await;
    let mut alice = ws_connect(&base, &alice_token).await;
    let mut bob = ws_connect(&base, &bob_token).await;
    drain_messages(&mut alice).await;
    drain_messages(&mut bob).await;

    voice(&mut alice, "join", &lounge).await;
    assert_eq!(
        states(&drain_messages(&mut bob).await, &lounge),
        [["alice"]]
    );
    voice(&mut bob, "join", &lounge).await;
    assert_eq!(
        states(&drain_messages(&mut alice).await, &lounge),
        [["alice", "bob"]]
    );

    // Straight into another channel: out of the first.
    voice(&mut alice, "join", &room).await;
    let events = drain_messages(&mut bob).await;
    assert_eq!(states(&events, &lounge), [["bob"]]);
    assert_eq!(states(&events, &room), [["alice"]]);

    voice(&mut bob, "leave", &lounge).await;
    assert_eq!(
        states(&drain_messages(&mut alice).await, &lounge),
        [Vec::<String>::new()]
    );
}
