//! Read state (crate::read_states): each person's read point per text channel and DM, moved by
//! acks over the gateway or REST, never back, with unread and mention counts from it.

mod common;

use axum::http::StatusCode;
use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

/// alice owns a server (with its general channel and "chat"); bob is a member; carol isn't.
struct Setup {
    base: String,
    pool: SqlitePool,
    server_id: String,
    general: String,
    chat: String,
    alice: (String, String),
    bob: (String, String),
    carol: (String, String),
}

impl Setup {
    async fn new() -> Self {
        let (base, pool) = start_server().await;
        let alice = common::create_test_user(&pool, "alice").await;
        let bob = common::create_test_user(&pool, "bob").await;
        let carol = common::create_test_user(&pool, "carol").await;
        let server_id = common::create_test_server(&pool, &alice.0, "S").await;
        common::add_member(&pool, &bob.0, &server_id, "member").await;
        let general: String =
            sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ? AND name = 'general'")
                .bind(&server_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        let chat = common::create_text_channel(&pool, &server_id, "chat").await;
        Self {
            base,
            pool,
            server_id,
            general,
            chat,
            alice,
            bob,
            carol,
        }
    }

    async fn read_states(&self, token: &str) -> Vec<Value> {
        let res = reqwest::Client::new()
            .get(format!("{}/api/me/read-states", self.base))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        res.json().await.unwrap()
    }

    async fn read_state(&self, token: &str, channel: &str) -> Value {
        self.read_states(token)
            .await
            .into_iter()
            .find(|s| s["channelId"] == channel)
            .unwrap_or_else(|| panic!("no read state for {channel}"))
    }

    async fn ack(&self, token: &str, channel: &str, body: Value) -> u16 {
        reqwest::Client::new()
            .post(format!("{}/api/channels/{channel}/ack", self.base))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    async fn dm(&self, a: &str, b: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let (first, second) = if a < b { (a, b) } else { (b, a) };
        sqlx::query(
            "INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(first)
        .bind(second)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&self.pool)
        .await
        .unwrap();
        id
    }
}

/// A time `secs` from now (negative: before).
fn from_now(secs: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(secs)).to_rfc3339()
}

async fn message(
    pool: &SqlitePool,
    channel: &str,
    sender: &str,
    content: &str,
    at: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(channel)
    .bind(sender)
    .bind(content)
    .bind(at)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn dm_message(pool: &SqlitePool, dm: &str, sender: &str, at: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at) VALUES (?, ?, ?, 'sealed', 1, ?)",
    )
    .bind(&id)
    .bind(dm)
    .bind(sender)
    .bind(at)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// The `read_state` events that arrive within a moment.
async fn read_state_events(ws: &mut WsStream) -> Vec<Value> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(400);
    while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(deadline, ws.next()).await {
        if let Message::Text(text) = frame {
            let event: Value = serde_json::from_str(&text).unwrap();
            if event["type"] == "read_state" {
                events.push(event);
            }
        }
    }
    events
}

#[tokio::test]
async fn nothing_from_before_read_state_began_turns_unread() {
    let s = Setup::new().await;
    message(
        &s.pool,
        &s.chat,
        &s.bob.0,
        "@alice from long ago",
        &from_now(-3600),
    )
    .await;

    let states = s.read_states(&s.alice.1).await;
    let channels: Vec<&Value> = states.iter().map(|st| &st["channelId"]).collect();
    assert_eq!(channels, [&json!(s.general), &json!(s.chat)]);
    for state in &states {
        assert_eq!(
            state,
            &json!({"channelId": state["channelId"], "lastReadAt": null, "lastReadMessageId": null,
                    "unread": false, "mentions": 0})
        );
    }

    // From here on, someone else's message is unread; your own isn't.
    message(&s.pool, &s.general, &s.alice.0, "mine", &from_now(1)).await;
    assert_eq!(s.read_state(&s.alice.1, &s.general).await["unread"], false);
    message(&s.pool, &s.chat, &s.bob.0, "new", &from_now(2)).await;
    let chat = s.read_state(&s.alice.1, &s.chat).await;
    assert_eq!(
        (&chat["unread"], &chat["mentions"]),
        (&json!(true), &json!(0))
    );
    assert!(chat["lastReadAt"].is_null());

    // A channel made later counts from its first message.
    let later = common::create_text_channel(&s.pool, &s.server_id, "later").await;
    message(&s.pool, &later, &s.bob.0, "first", &from_now(3)).await;
    assert_eq!(s.read_state(&s.alice.1, &later).await["unread"], true);
    // Rooms and voice channels have no read state; other servers' channels aren't listed.
    let voice = common::create_voice_channel(&s.pool, &s.server_id, "Lounge").await;
    let elsewhere = common::create_test_server(&s.pool, &s.carol.0, "Other").await;
    let listed: Vec<Value> = s.read_states(&s.alice.1).await;
    assert!(!listed.iter().any(|st| st["channelId"] == voice));
    assert_eq!(listed.len(), 3, "{listed:?} ({elsewhere})");
}

#[tokio::test]
async fn an_ack_moves_the_read_point_forward_and_never_back() {
    let s = Setup::new().await;
    s.read_states(&s.alice.1).await;
    let (t1, t2, t3) = (from_now(1), from_now(2), from_now(3));
    let m1 = message(&s.pool, &s.chat, &s.bob.0, "one", &t1).await;
    let m2 = message(&s.pool, &s.chat, &s.bob.0, "two @alice", &t2).await;
    let m3 = message(&s.pool, &s.chat, &s.bob.0, "three @alice", &t3).await;
    assert_eq!(s.read_state(&s.alice.1, &s.chat).await["mentions"], 2);

    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": m2})).await,
        204
    );
    assert_eq!(
        s.read_state(&s.alice.1, &s.chat).await,
        json!({"channelId": s.chat, "lastReadAt": t2, "lastReadMessageId": m2,
               "unread": true, "mentions": 1})
    );

    // An older message doesn't move it back.
    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": m1})).await,
        204
    );
    assert_eq!(
        s.read_state(&s.alice.1, &s.chat).await["lastReadMessageId"],
        json!(m2)
    );

    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": m3})).await,
        204
    );
    let state = s.read_state(&s.alice.1, &s.chat).await;
    assert_eq!(
        (&state["unread"], &state["mentions"]),
        (&json!(false), &json!(0))
    );
    // It is alice's alone.
    assert_eq!(
        s.read_state(&s.bob.1, &s.chat).await["lastReadAt"],
        Value::Null
    );
}

#[tokio::test]
async fn an_ack_before_the_baseline_changes_nothing() {
    let s = Setup::new().await;
    let old = message(&s.pool, &s.chat, &s.bob.0, "old", &from_now(-60)).await;
    s.read_states(&s.alice.1).await;
    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": old})).await,
        204
    );
    assert!(s.read_state(&s.alice.1, &s.chat).await["lastReadAt"].is_null());
}

#[tokio::test]
async fn acks_that_dont_fit_are_refused() {
    let s = Setup::new().await;
    let in_chat = message(&s.pool, &s.chat, &s.bob.0, "hi", &from_now(1)).await;
    let in_general = message(&s.pool, &s.general, &s.bob.0, "hi", &from_now(1)).await;
    let theirs = s.dm(&s.bob.0, &s.carol.0).await;

    let cases = [
        (
            &s.alice.1,
            s.chat.as_str(),
            json!({"messageId": "no-such-message"}),
            404,
        ),
        (
            &s.alice.1,
            s.chat.as_str(),
            json!({"messageId": in_general}),
            404,
        ),
        (
            &s.alice.1,
            "no-such-channel",
            json!({"messageId": in_chat}),
            404,
        ),
        (
            &s.carol.1,
            s.chat.as_str(),
            json!({"messageId": in_chat}),
            403,
        ),
        (
            &s.alice.1,
            theirs.as_str(),
            json!({"messageId": in_chat}),
            403,
        ),
        (&s.alice.1, s.chat.as_str(), json!({}), 400),
    ];
    for (token, channel, body, wanted) in cases {
        assert_eq!(
            s.ack(token, channel, body.clone()).await,
            wanted,
            "{channel} {body}"
        );
    }
    let unauthenticated = reqwest::Client::new()
        .post(format!("{}/api/channels/{}/ack", s.base, s.chat))
        .json(&json!({"messageId": in_chat}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_moved_read_point_reaches_all_of_the_users_connections() {
    let s = Setup::new().await;
    s.read_states(&s.alice.1).await;
    let (t1, t2) = (from_now(1), from_now(2));
    let m1 = message(&s.pool, &s.chat, &s.bob.0, "one", &t1).await;
    let m2 = message(&s.pool, &s.chat, &s.bob.0, "two", &t2).await;
    let mut desktop = ws_connect(&s.base, &s.alice.1).await;
    let mut phone = ws_connect(&s.base, &s.alice.1).await;
    let mut bob = ws_connect(&s.base, &s.bob.1).await;
    for ws in [&mut desktop, &mut phone, &mut bob] {
        drain_messages(ws).await;
    }

    send_json(
        &mut desktop,
        &json!({"type": "ack", "channelId": s.chat, "messageId": m2}),
    )
    .await;
    let wanted = json!({"type": "read_state", "channelId": s.chat, "lastReadAt": t2, "lastReadMessageId": m2});
    assert_eq!(read_state_events(&mut desktop).await, vec![wanted.clone()]);
    assert_eq!(read_state_events(&mut phone).await, vec![wanted]);
    assert!(read_state_events(&mut bob).await.is_empty());

    // Not moved, nothing said: an older message, or one that isn't there.
    send_json(
        &mut phone,
        &json!({"type": "ack", "channelId": s.chat, "messageId": m1}),
    )
    .await;
    send_json(
        &mut phone,
        &json!({"type": "ack", "channelId": s.chat, "messageId": "nope"}),
    )
    .await;
    assert!(read_state_events(&mut desktop).await.is_empty());

    // REST acks are announced the same way.
    let m3 = message(&s.pool, &s.chat, &s.bob.0, "three", &from_now(3)).await;
    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": m3})).await,
        204
    );
    let events = read_state_events(&mut desktop).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["lastReadMessageId"], json!(m3));
}

#[tokio::test]
async fn mentions_are_counted_as_the_desktop_finds_them() {
    let s = Setup::new().await;
    s.read_states(&s.alice.1).await;
    let texts = [
        ("@alice hi", true),
        ("@ALICE", true),
        ("hey @everyone", true),
        ("@here!", true),
        ("(@alice)", true),
        ("mail bob@alice.com", false),
        ("@alicex", false),
        ("x@alice", false),
        ("plain", false),
    ];
    for (i, (text, _)) in texts.iter().enumerate() {
        message(&s.pool, &s.chat, &s.bob.0, text, &from_now(1 + i as i64)).await;
    }
    let wanted = texts.iter().filter(|(_, mention)| *mention).count();
    assert_eq!(s.read_state(&s.alice.1, &s.chat).await["mentions"], wanted);
    // Your own @-yourself doesn't count.
    message(
        &s.pool,
        &s.chat,
        &s.alice.0,
        "@alice note to self",
        &from_now(20),
    )
    .await;
    assert_eq!(s.read_state(&s.alice.1, &s.chat).await["mentions"], wanted);
}

#[tokio::test]
async fn mentions_are_counted_over_the_newest_500() {
    let s = Setup::new().await;
    s.read_states(&s.alice.1).await;
    let start = chrono::Utc::now() + chrono::Duration::seconds(1);
    for i in 0..510 {
        let at = (start + chrono::Duration::milliseconds(i)).to_rfc3339();
        message(&s.pool, &s.chat, &s.bob.0, "@alice", &at).await;
    }
    assert_eq!(s.read_state(&s.alice.1, &s.chat).await["mentions"], 500);
}

#[tokio::test]
async fn a_dm_counts_every_message_from_the_other_person() {
    let s = Setup::new().await;
    let dm = s.dm(&s.alice.0, &s.bob.0).await;
    s.read_states(&s.alice.1).await;
    let d1 = dm_message(&s.pool, &dm, &s.bob.0, &from_now(1)).await;
    let d2 = dm_message(&s.pool, &dm, &s.bob.0, &from_now(2)).await;
    dm_message(&s.pool, &dm, &s.alice.0, &from_now(3)).await;
    dm_message(&s.pool, &dm, &s.bob.0, &from_now(4)).await;

    let state = s.read_state(&s.alice.1, &dm).await;
    assert_eq!(
        (&state["unread"], &state["mentions"]),
        (&json!(true), &json!(3))
    );

    let mut phone = ws_connect(&s.base, &s.alice.1).await;
    drain_messages(&mut phone).await;
    send_json(
        &mut phone,
        &json!({"type": "ack", "channelId": dm, "messageId": d2}),
    )
    .await;
    assert_eq!(read_state_events(&mut phone).await.len(), 1);
    assert_eq!(s.read_state(&s.alice.1, &dm).await["mentions"], 1);
    // A DM's message only counts in its own DM.
    assert_eq!(
        s.ack(&s.alice.1, &s.chat, json!({"messageId": d1})).await,
        404
    );
    // The DM is bob's too, but its read point isn't.
    assert_eq!(s.read_state(&s.bob.1, &dm).await["mentions"], 1);
}

/// A thread is read as a channel is: unread for whoever follows it (as the desktop shows threads),
/// its mentions counted for everyone; an archived one drops out.
#[tokio::test]
async fn a_thread_is_read_as_a_channel_is_and_unread_for_its_followers() {
    let s = Setup::new().await;
    common::add_member(&s.pool, &s.carol.0, &s.server_id, "member").await;
    for token in [&s.alice.1, &s.bob.1, &s.carol.1] {
        s.read_states(token).await;
    }
    let starter = message(&s.pool, &s.chat, &s.alice.0, "plan", &from_now(1)).await;
    let thread: Value = reqwest::Client::new()
        .post(format!("{}/api/channels/{}/threads", s.base, s.chat))
        .bearer_auth(&s.alice.1)
        .json(&json!({"messageId": starter}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let thread = thread["id"].as_str().unwrap().to_string();
    let first = message(&s.pool, &thread, &s.bob.0, "first", &from_now(2)).await;
    message(
        &s.pool,
        &thread,
        &s.bob.0,
        "@alice @carol look",
        &from_now(3),
    )
    .await;

    // Alice started it, so follows it; Carol doesn't, but her mention counts.
    let alice = s.read_state(&s.alice.1, &thread).await;
    assert_eq!(
        (&alice["unread"], &alice["mentions"]),
        (&json!(true), &json!(1))
    );
    let carol = s.read_state(&s.carol.1, &thread).await;
    assert_eq!(
        (&carol["unread"], &carol["mentions"]),
        (&json!(false), &json!(1))
    );

    // Read in the thread as in a channel.
    assert_eq!(
        s.ack(&s.alice.1, &thread, json!({"messageId": first}))
            .await,
        204
    );
    assert_eq!(
        s.read_state(&s.alice.1, &thread).await["lastReadMessageId"],
        json!(first)
    );
    assert_eq!(s.read_state(&s.alice.1, &thread).await["mentions"], 1);

    sqlx::query("UPDATE threads SET archived_at = ? WHERE channel_id = ?")
        .bind(from_now(4))
        .bind(&thread)
        .execute(&s.pool)
        .await
        .unwrap();
    let listed = s.read_states(&s.alice.1).await;
    assert!(!listed.iter().any(|st| st["channelId"] == json!(thread)));
}
