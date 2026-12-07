//! Notification settings on the server (crate::notification_settings): the desktop's store as one
//! document per person, validated, and passed to their other devices when saved.

mod common;

use common::ws_helpers::{drain_messages, start_server, ws_connect, WsStream};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

fn defaults() -> Value {
    json!({
        "defaultChannelSetting": "only_mentions",
        "channelSettings": {},
        "categorySettings": {},
        "mutedChannels": {},
        "mutedCategories": {},
        "mutedMentionChannels": {},
        "mutedMentionCategories": {},
    })
}

/// A document with everything set.
fn saved() -> Value {
    json!({
        "defaultChannelSetting": "all",
        "channelSettings": {"ch1": "none", "ch2": "default", "ch3": "only_mentions"},
        "categorySettings": {"cat1": "all", "cat2": "none"},
        "mutedChannels": {"ch1": -1, "ch4": 4_102_444_800_000_i64},
        "mutedCategories": {"cat2": 1_700_000_000_000_i64},
        "mutedMentionChannels": {"ch3": true},
        "mutedMentionCategories": {"cat1": false},
    })
}

/// `saved()` with `key` set to `value`, or left out when `value` is null.
fn with(key: &str, value: Value) -> Value {
    let mut document = saved();
    if value.is_null() {
        document.as_object_mut().unwrap().remove(key);
    } else {
        document[key] = value;
    }
    document
}

async fn get(base: &str, token: &str) -> Value {
    let res = reqwest::Client::new()
        .get(format!("{base}/api/me/notification-settings"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    res.json().await.unwrap()
}

async fn put(base: &str, token: &str, document: &Value) -> u16 {
    reqwest::Client::new()
        .put(format!("{base}/api/me/notification-settings"))
        .bearer_auth(token)
        .json(document)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

async fn settings_events(ws: &mut WsStream) -> Vec<Value> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(400);
    while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(deadline, ws.next()).await {
        if let Message::Text(text) = frame {
            let event: Value = serde_json::from_str(&text).unwrap();
            if event["type"] == "notification_settings" {
                events.push(event);
            }
        }
    }
    events
}

#[tokio::test]
async fn someone_who_never_saved_gets_the_defaults() {
    let (base, pool) = start_server().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    assert_eq!(
        get(&base, &token).await,
        json!({"settings": defaults(), "stored": false})
    );
}

#[tokio::test]
async fn the_whole_document_is_saved_and_read_back() {
    let (base, pool) = start_server().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let (_, other) = common::create_test_user(&pool, "bob").await;

    assert_eq!(put(&base, &token, &saved()).await, 204);
    assert_eq!(
        get(&base, &token).await,
        json!({"settings": saved(), "stored": true})
    );
    // A later save replaces it all.
    assert_eq!(put(&base, &token, &defaults()).await, 204);
    assert_eq!(
        get(&base, &token).await,
        json!({"settings": defaults(), "stored": true})
    );
    // Each person's own.
    assert_eq!(get(&base, &other).await["stored"], false);
}

#[tokio::test]
async fn a_document_with_unknown_values_is_refused() {
    let (base, pool) = start_server().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    assert_eq!(put(&base, &token, &saved()).await, 204);

    let long = "x".repeat(65);
    let many: serde_json::Map<String, Value> =
        (0..501).map(|i| (format!("ch{i}"), json!(-1))).collect();
    let refused = [
        with("defaultChannelSetting", json!("default")),
        with("defaultChannelSetting", json!("loud")),
        with("channelSettings", json!({"ch1": "sometimes"})),
        with("categorySettings", json!({"cat1": "default"})),
        with("mutedChannels", json!({"ch1": -2})),
        with("mutedChannels", json!({"ch1": "forever"})),
        with("mutedCategories", json!({"cat1": 1.5})),
        with("mutedMentionChannels", json!({"ch1": 1})),
        with("channelSettings", json!({long: "all"})),
        with("mutedChannels", Value::Object(many)),
        with("mutedMentionCategories", Value::Null),
        json!("all"),
    ];
    for document in refused {
        assert_eq!(put(&base, &token, &document).await, 400, "{document}");
    }
    // What was saved stays.
    assert_eq!(get(&base, &token).await["settings"], saved());
}

#[tokio::test]
async fn a_save_reaches_the_persons_other_devices() {
    let (base, pool) = start_server().await;
    let (alice, desktop_token) = common::create_test_user(&pool, "alice").await;
    let phone_token = flux_server::auth::create_session(&pool, &alice)
        .await
        .unwrap();
    let (_, bob_token) = common::create_test_user(&pool, "bob").await;
    let mut desktop = ws_connect(&base, &desktop_token).await;
    let mut phone = ws_connect(&base, &phone_token).await;
    let mut bob = ws_connect(&base, &bob_token).await;
    for ws in [&mut desktop, &mut phone, &mut bob] {
        drain_messages(ws).await;
    }

    assert_eq!(put(&base, &desktop_token, &saved()).await, 204);
    assert_eq!(
        settings_events(&mut phone).await,
        vec![json!({"type": "notification_settings", "settings": saved()})]
    );
    assert!(settings_events(&mut desktop).await.is_empty());
    assert!(settings_events(&mut bob).await.is_empty());

    // A refused document reaches nobody.
    assert_eq!(
        put(
            &base,
            &phone_token,
            &with("defaultChannelSetting", json!("x"))
        )
        .await,
        400
    );
    assert!(settings_events(&mut desktop).await.is_empty());
}
