//! Acknowledged sends (crate::sending): a send may carry a nonce, echoed on its `message` event; a
//! repeat within two minutes stores nothing and answers the sender with that message; a refused
//! send answers with its nonce. REST sends (`POST /api/channels/{id}/messages`) do the same.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

/// alice owns a server with a text channel; bob is a member; carol isn't.
struct Setup {
    base: String,
    pool: SqlitePool,
    channel: String,
    alice: (String, String),
    bob: (String, String),
    carol: (String, String),
}

impl Setup {
    async fn new(config: Config) -> Self {
        let (base, pool) = start_server_with(config).await;
        let alice = common::create_test_user(&pool, "alice").await;
        let bob = common::create_test_user(&pool, "bob").await;
        let carol = common::create_test_user(&pool, "carol").await;
        let server_id = common::create_test_server(&pool, &alice.0, "S").await;
        common::add_member(&pool, &bob.0, &server_id, "member").await;
        let channel = common::create_text_channel(&pool, &server_id, "chat").await;
        Self {
            base,
            pool,
            channel,
            alice,
            bob,
            carol,
        }
    }

    async fn default() -> Self {
        Self::new(common::test_config()).await
    }

    /// A gateway connection subscribed to the channel, with what it was sent on connecting read.
    async fn subscribed(&self, token: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        send_json(
            &mut ws,
            &json!({"type": "join_channel", "channelId": self.channel}),
        )
        .await;
        drain_messages(&mut ws).await;
        ws
    }

    async fn stored(&self) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE channel_id = ?")
            .bind(&self.channel)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn post(&self, token: &str, channel: &str, body: Value) -> (u16, Value) {
        let res = reqwest::Client::new()
            .post(format!("{}/api/channels/{channel}/messages", self.base))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status().as_u16();
        (status, res.json().await.unwrap_or(Value::Null))
    }
}

fn send(channel: &str, content: &str, nonce: Option<Value>) -> Value {
    let mut event = json!({"type": "send_message", "channelId": channel, "content": content});
    if let Some(nonce) = nonce {
        event["nonce"] = nonce;
    }
    event
}

/// The next event of type `kind` within a second, skipping others.
async fn next(ws: &mut WsStream, kind: &str) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let event: Value = serde_json::from_str(&text).unwrap();
                if event["type"] == kind {
                    return Some(event);
                }
            }
            Ok(Some(Ok(_))) => {}
            _ => return None,
        }
    }
}

#[tokio::test]
async fn a_send_with_a_nonce_is_stored_once_and_acknowledged_again() {
    let s = Setup::default().await;
    let mut alice = s.subscribed(&s.alice.1).await;
    let mut bob = s.subscribed(&s.bob.1).await;

    send_json(&mut alice, &send(&s.channel, "hello", Some(json!("n-1")))).await;
    let echo = next(&mut alice, "message")
        .await
        .expect("the sender's echo");
    assert_eq!(echo["nonce"], "n-1");
    assert_eq!(echo["message"]["content"], "hello");
    let seen = next(&mut bob, "message").await.expect("bob's copy");
    assert_eq!(seen["nonce"], "n-1");
    assert_eq!(seen["message"], echo["message"]);

    // The same nonce again, as after a dropped connection: nothing stored, the sender told again.
    send_json(&mut alice, &send(&s.channel, "hello", Some(json!("n-1")))).await;
    let again = next(&mut alice, "message")
        .await
        .expect("acknowledged again");
    assert_eq!(again, echo);
    assert!(next(&mut bob, "message").await.is_none());
    assert_eq!(s.stored().await, 1);

    // From a new connection that hasn't subscribed to the channel: it alone hears.
    let mut reconnected = ws_connect(&s.base, &s.alice.1).await;
    drain_messages(&mut reconnected).await;
    send_json(
        &mut reconnected,
        &send(&s.channel, "hello", Some(json!("n-1"))),
    )
    .await;
    assert_eq!(next(&mut reconnected, "message").await, Some(echo));
    assert!(next(&mut alice, "message").await.is_none());
    assert_eq!(s.stored().await, 1);
}

#[tokio::test]
async fn nonces_are_each_users_own_and_last_two_minutes() {
    let s = Setup::new(Config {
        send_nonce_ttl: Duration::from_millis(300),
        ..common::test_config()
    })
    .await;
    let mut alice = s.subscribed(&s.alice.1).await;
    let mut bob = s.subscribed(&s.bob.1).await;

    send_json(&mut alice, &send(&s.channel, "one", Some(json!("same")))).await;
    let first = next(&mut alice, "message").await.unwrap();
    assert_eq!(next(&mut bob, "message").await.unwrap(), first);
    send_json(&mut bob, &send(&s.channel, "two", Some(json!("same")))).await;
    let other = next(&mut bob, "message").await.unwrap();
    assert_eq!(other["message"]["content"], "two");
    assert_eq!(s.stored().await, 2);

    tokio::time::sleep(Duration::from_millis(400)).await;
    drain_messages(&mut alice).await;
    send_json(&mut alice, &send(&s.channel, "one", Some(json!("same")))).await;
    let later = next(&mut alice, "message").await.unwrap();
    assert_ne!(later["message"]["id"], first["message"]["id"]);
    assert_eq!(s.stored().await, 3);
}

#[tokio::test]
async fn a_nonce_that_isnt_one_is_ignored() {
    let s = Setup::default().await;
    let mut alice = s.subscribed(&s.alice.1).await;

    for nonce in [json!("a b"), json!("x".repeat(65)), json!(""), json!(42)] {
        for _ in 0..2 {
            send_json(&mut alice, &send(&s.channel, "hi", Some(nonce.clone()))).await;
            let event = next(&mut alice, "message").await.unwrap();
            assert!(event.get("nonce").is_none(), "{event}");
        }
    }
    assert_eq!(s.stored().await, 8);
}

#[tokio::test]
async fn a_refused_send_answers_with_its_nonce() {
    let s = Setup::default().await;
    let mut alice = s.subscribed(&s.alice.1).await;
    let mut carol = ws_connect(&s.base, &s.carol.1).await;
    drain_messages(&mut carol).await;

    let too_long = "x".repeat(9000);
    send_json(
        &mut alice,
        &send(&s.channel, &too_long, Some(json!("n-long"))),
    )
    .await;
    assert_eq!(
        next(&mut alice, "error").await,
        Some(json!({"type": "error", "message": "Message too long", "nonce": "n-long"}))
    );
    send_json(
        &mut alice,
        &send("no-such-channel", "hi", Some(json!("n-gone"))),
    )
    .await;
    assert_eq!(
        next(&mut alice, "error").await,
        Some(json!({"type": "error", "message": "Channel not found", "nonce": "n-gone"}))
    );
    send_json(&mut carol, &send(&s.channel, "hi", Some(json!("n-out")))).await;
    assert_eq!(
        next(&mut carol, "error").await,
        Some(json!({"type": "error", "message": "Not a member of this server", "nonce": "n-out"}))
    );
    // Without a nonce, the error has none.
    send_json(&mut alice, &send(&s.channel, "", None)).await;
    assert_eq!(
        next(&mut alice, "error").await,
        Some(json!({"type": "error", "message": "Message content is required"}))
    );
    assert_eq!(s.stored().await, 0);

    // A refusal claims nothing: the nonce works for a send that is let through.
    send_json(
        &mut alice,
        &send(&s.channel, "fixed", Some(json!("n-long"))),
    )
    .await;
    let sent = next(&mut alice, "message").await.unwrap();
    assert_eq!(sent["nonce"], "n-long");
    assert_eq!(s.stored().await, 1);
}

#[tokio::test]
async fn a_rest_send_is_a_history_item_sent_to_the_channel() {
    let s = Setup::default().await;
    let mut bob = s.subscribed(&s.bob.1).await;

    let (status, item) = s
        .post(
            &s.alice.1,
            &s.channel,
            json!({"content": "from a notification", "nonce": "r-1"}),
        )
        .await;
    assert_eq!(status, 201);
    let keys: Vec<&str> = item
        .as_object()
        .unwrap()
        .keys()
        .map(|k| k.as_str())
        .collect();
    assert_eq!(
        keys,
        [
            "channelId",
            "content",
            "createdAt",
            "editedAt",
            "id",
            "senderId"
        ]
    );
    assert_eq!(item["channelId"], s.channel);
    assert_eq!(item["senderId"], s.alice.0);
    assert_eq!(item["content"], "from a notification");
    assert!(item["editedAt"].is_null());

    let seen = next(&mut bob, "message")
        .await
        .expect("sent to the channel");
    assert_eq!(seen["nonce"], "r-1");
    assert_eq!(seen["message"], item);

    // A repeat: 200 with the original, nothing stored or sent.
    let (status, again) = s
        .post(
            &s.alice.1,
            &s.channel,
            json!({"content": "from a notification", "nonce": "r-1"}),
        )
        .await;
    assert_eq!((status, &again), (200, &item));
    assert!(next(&mut bob, "message").await.is_none());
    assert_eq!(s.stored().await, 1);

    // With an upload, which it claims as on the gateway.
    let upload = common::create_test_attachment(&s.pool, &s.alice.0, "pic.png", "image/png").await;
    let (status, item) = s
        .post(
            &s.alice.1,
            &s.channel,
            json!({"content": " ", "attachmentIds": [upload]}),
        )
        .await;
    assert_eq!(status, 201);
    assert_eq!(item["attachments"][0]["id"], upload);
    assert_eq!(item["attachments"][0]["messageId"], item["id"]);
}

#[tokio::test]
async fn a_rest_send_is_refused_as_the_gateway_refuses() {
    let s = Setup::default().await;
    let refusals = [
        (&s.alice.1, s.channel.as_str(), json!({"content": ""}), 400),
        (
            &s.alice.1,
            s.channel.as_str(),
            json!({"content": "x".repeat(9000)}),
            400,
        ),
        (
            &s.alice.1,
            s.channel.as_str(),
            json!({"text": "no content"}),
            400,
        ),
        (
            &s.carol.1,
            s.channel.as_str(),
            json!({"content": "hi"}),
            403,
        ),
        (&s.alice.1, "no-such-channel", json!({"content": "hi"}), 404),
    ];
    for (token, channel, body, wanted) in refusals {
        let (status, answer) = s.post(token, channel, body.clone()).await;
        assert_eq!(status, wanted, "{body}: {answer}");
        assert!(answer["error"].is_string(), "{answer}");
    }
    let (status, _) = s
        .post("not-a-session", &s.channel, json!({"content": "hi"}))
        .await;
    assert_eq!(status, 401);
    assert_eq!(s.stored().await, 0);
}

#[tokio::test]
async fn a_nonce_names_one_message_over_the_gateway_and_rest() {
    let s = Setup::default().await;
    let mut alice = s.subscribed(&s.alice.1).await;

    send_json(&mut alice, &send(&s.channel, "typed", Some(json!("both")))).await;
    let sent = next(&mut alice, "message").await.unwrap();
    let (status, item) = s
        .post(
            &s.alice.1,
            &s.channel,
            json!({"content": "typed", "nonce": "both"}),
        )
        .await;
    assert_eq!((status, &item), (200, &sent["message"]));

    // Two at once with a new nonce: one stores, the other waits for it and gets the same message.
    let body = json!({"content": "twice", "nonce": "racing"});
    let ((first, a), (second, b)) = tokio::join!(
        s.post(&s.alice.1, &s.channel, body.clone()),
        s.post(&s.alice.1, &s.channel, body.clone())
    );
    let mut statuses = [first, second];
    statuses.sort();
    assert_eq!(statuses, [200, 201]);
    assert_eq!(a, b);
    assert_eq!(s.stored().await, 2);
}

fn poll_send(channel: &str, answers: &[&str], nonce: &str) -> Value {
    json!({"type": "send_message", "channelId": channel, "content": "Lunch?", "nonce": nonce,
           "poll": {"question": "Lunch?", "answers": answers, "durationHours": 4}})
}

/// Polls are sent with `send_message` too: a nonce names one, and a repeat brings it back.
#[tokio::test]
async fn a_poll_sent_with_a_nonce_is_stored_once() {
    let s = Setup::default().await;
    let mut alice = s.subscribed(&s.alice.1).await;
    let mut bob = s.subscribed(&s.bob.1).await;

    send_json(&mut alice, &poll_send(&s.channel, &["Yes", "No"], "poll-1")).await;
    let echo = next(&mut alice, "message")
        .await
        .expect("the sender's echo");
    assert_eq!(echo["nonce"], "poll-1");
    assert_eq!(echo["message"]["poll"]["question"], "Lunch?");
    let seen = next(&mut bob, "message").await.expect("bob's copy");
    assert_eq!(seen["message"]["id"], echo["message"]["id"]);

    send_json(&mut alice, &poll_send(&s.channel, &["Yes", "No"], "poll-1")).await;
    let again = next(&mut alice, "message")
        .await
        .expect("acknowledged again");
    assert_eq!(again["message"]["id"], echo["message"]["id"]);
    assert_eq!(again["nonce"], "poll-1");
    assert_eq!(again["message"]["poll"]["answers"], json!(["Yes", "No"]));
    assert!(next(&mut bob, "message").await.is_none());
    let polls: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM polls")
        .fetch_one(&s.pool)
        .await
        .unwrap();
    assert_eq!((s.stored().await, polls), (1, 1));

    // A poll that can't be posted answers with its nonce.
    send_json(&mut alice, &poll_send(&s.channel, &["Only one"], "poll-2")).await;
    let refused = next(&mut alice, "error").await.expect("refused");
    assert_eq!(refused["nonce"], "poll-2");
    assert_eq!(s.stored().await, 1);
}

/// A message sent into a thread, over REST too, counts there as one sent over the gateway does.
#[tokio::test]
async fn a_rest_send_into_a_thread_counts_in_it() {
    let s = Setup::default().await;
    let (_, starter) = s
        .post(
            &s.alice.1,
            &s.channel,
            json!({"content": "plan for friday"}),
        )
        .await;
    let thread: Value = reqwest::Client::new()
        .post(format!("{}/api/channels/{}/threads", s.base, s.channel))
        .bearer_auth(&s.alice.1)
        .json(&json!({"messageId": starter["id"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let mut watching = s.subscribed(&s.alice.1).await;

    let body = json!({"content": "count me in", "nonce": "t-1"});
    let (status, item) = s.post(&s.bob.1, &thread_id, body.clone()).await;
    assert_eq!(status, 201);
    assert_eq!(item["channelId"], json!(thread_id));
    let update = next(&mut watching, "thread_update")
        .await
        .expect("the starter's line");
    assert_eq!(update["thread"]["messageCount"], 1);

    // Repeated: nothing new in the thread.
    let (status, again) = s.post(&s.bob.1, &thread_id, body).await;
    assert_eq!((status, &again["id"]), (200, &item["id"]));
    let found: Value = reqwest::Client::new()
        .get(format!("{}/api/threads/{thread_id}", s.base))
        .bearer_auth(&s.bob.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // Posting in a thread follows it.
    assert_eq!(
        (&found["messageCount"], &found["following"]),
        (&json!(1), &json!(true))
    );
}
