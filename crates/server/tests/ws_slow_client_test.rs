//! A gateway connection that stops reading its events is closed once it falls too far behind
//! (ws::gateway::outbox), instead of the server keeping everything sent to it.

mod common;

use common::ws_helpers::{drain_messages, start_server_with, ws_connect};
use flux_server::config::Config;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
async fn a_client_that_stops_reading_is_disconnected_and_the_others_stay() {
    // A small limit, still well above what a reading client has waiting (128 of the events below).
    let config = Config {
        gateway_outbox_limit: 1024 * 1024,
        ..common::test_config()
    };
    let (base, pool) = start_server_with(config).await;
    let (stuck_id, stuck_token) = common::create_test_user(&pool, "stuck").await;
    let (talker_id, talker_token) = common::create_test_user(&pool, "talker").await;
    let (_, observer_token) = common::create_test_user(&pool, "observer").await;

    let mut stuck = ws_connect(&base, &stuck_token).await;
    drain_messages(&mut stuck).await;
    // From here on the stuck client reads nothing.

    // The observer and the talker read everything, as working clients do.
    let mut observer = ws_connect(&base, &observer_token).await;
    drain_messages(&mut observer).await;
    let (offline_tx, offline_rx) = tokio::sync::oneshot::channel();
    let stuck_user = stuck_id.clone();
    tokio::spawn(async move {
        let mut offline_tx = Some(offline_tx);
        while let Some(Ok(message)) = observer.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            let event: Value = serde_json::from_str(&text).unwrap();
            let gone = event["type"] == "presence"
                && event["userId"] == stuck_user
                && event["status"] == "offline";
            if gone {
                if let Some(tx) = offline_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    });
    let (mut talker, mut talker_events) = ws_connect(&base, &talker_token).await.split();
    tokio::spawn(async move { while talker_events.next().await.is_some() {} });

    // 32 MB of activity updates, which go to everyone: more than the sockets and the stuck
    // client's queue hold.
    let name = "x".repeat(8 * 1024);
    for _ in 0..4096 {
        let event = json!({"type": "update_activity", "activity": {"name": name, "activityType": "playing"}});
        talker
            .send(Message::Text(event.to_string().into()))
            .await
            .unwrap();
    }

    tokio::time::timeout(Duration::from_secs(20), offline_rx)
        .await
        .expect("the stuck client was never disconnected")
        .unwrap();

    // Its socket ends after what was already on its way.
    let ended = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match stuck.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "the stuck client's socket stayed open");

    // Someone connecting now is told the talker is online, and not the stuck client.
    // The server may still be working through the flood, so wait for the talker's presence
    // rather than for a short quiet spell, then take what else came with it.
    let mut checker = ws_connect(&base, &observer_token).await;
    let mut online: Vec<Value> = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(Ok(Message::Text(text))) = checker.next().await {
            let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
            if m["type"] == "presence" && m["status"] == "online" {
                online.push(m["userId"].clone());
                if m["userId"] == json!(talker_id) {
                    break;
                }
            }
        }
    })
    .await;
    online.extend(
        drain_messages(&mut checker)
            .await
            .into_iter()
            .filter(|m| m["type"] == "presence" && m["status"] == "online")
            .map(|m| m["userId"].clone()),
    );
    assert!(online.contains(&json!(talker_id)), "{online:?}");
    assert!(!online.contains(&json!(stuck_id)), "{online:?}");
}
