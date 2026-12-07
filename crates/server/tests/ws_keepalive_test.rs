//! Gateway keepalive (ws::handler): the server pings every connection and closes one it has heard
//! nothing from (no frame, no pong) for the silence limit, as a disconnect.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

fn config(ping_ms: u64, silence_ms: u64) -> Config {
    Config {
        gateway_ping_every: Duration::from_millis(ping_ms),
        gateway_silence_limit: Duration::from_millis(silence_ms),
        ..common::test_config()
    }
}

/// Reads (and so answers pings) for `ms`: the pings and the text events that came.
async fn read_for(ws: &mut WsStream, ms: u64) -> (usize, Vec<Value>) {
    let deadline = Instant::now() + Duration::from_millis(ms);
    let (mut pings, mut events) = (0, Vec::new());
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(Message::Ping(_)))) => pings += 1,
            Ok(Some(Ok(Message::Text(text)))) => events.push(serde_json::from_str(&text).unwrap()),
            Ok(Some(Ok(_))) => {}
            Ok(_) => panic!("the connection ended"),
            Err(_) => return (pings, events),
        }
    }
}

fn went_offline(events: &[Value], user_id: &str) -> bool {
    events
        .iter()
        .any(|e| e["type"] == "presence" && e["userId"] == user_id && e["status"] == "offline")
}

#[tokio::test]
async fn every_connection_is_pinged() {
    let (base, pool) = start_server_with(config(100, 10_000)).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let mut ws = ws_connect(&base, &token).await;

    let (pings, _) = read_for(&mut ws, 550).await;
    assert!((4..=6).contains(&pings), "{pings} pings in 550 ms");
}

#[tokio::test]
async fn a_connection_heard_from_stays_open() {
    let (base, pool) = start_server_with(config(50, 300)).await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (_, bob_token) = common::create_test_user(&pool, "bob").await;
    let mut alice_ws = ws_connect(&base, &alice_token).await;
    let mut bob_ws = ws_connect(&base, &bob_token).await;
    drain_messages(&mut bob_ws).await;

    // Alice's client answers each ping as it reads, for well over the silence limit.
    let (alice_side, bob_side) =
        tokio::join!(read_for(&mut alice_ws, 1200), read_for(&mut bob_ws, 1200));
    assert!(alice_side.0 >= 10, "{} pings", alice_side.0);
    assert!(!went_offline(&bob_side.1, &alice), "{:?}", bob_side.1);

    // Still connected: she hears what is sent.
    send_json(
        &mut bob_ws,
        &json!({"type": "update_status", "status": "idle"}),
    )
    .await;
    let (_, events) = read_for(&mut alice_ws, 300).await;
    assert!(events
        .iter()
        .any(|e| e["type"] == "presence" && e["status"] == "idle"));
}

#[tokio::test]
async fn a_silent_connection_is_closed_as_a_disconnect() {
    let (base, pool) = start_server_with(config(50, 300)).await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (_, bob_token) = common::create_test_user(&pool, "bob").await;
    let mut bob_ws = ws_connect(&base, &bob_token).await;
    drain_messages(&mut bob_ws).await;

    // Alice's client reads nothing from here on, so never answers a ping: a phone asleep.
    let connected_at = Instant::now();
    let mut alice_ws = ws_connect(&base, &alice_token).await;
    let mut offline_at = None;
    while connected_at.elapsed() < Duration::from_secs(3) {
        let (_, events) = read_for(&mut bob_ws, 50).await;
        if went_offline(&events, &alice) {
            offline_at = Some(connected_at.elapsed());
            break;
        }
    }
    let offline_at = offline_at.expect("alice was never taken offline");
    assert!(offline_at >= Duration::from_millis(300), "{offline_at:?}");

    // Her socket ends after what was already on its way to it.
    let ended = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match alice_ws.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "alice's socket stayed open");
}
