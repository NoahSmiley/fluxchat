//! Forwarding: a channel message into a text channel of the same server, as a new message by the
//! forwarder holding a snapshot of the original, its mentions defused in `content`, with its own
//! copies of the original's files.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// alice owns the server, bob and dave are members; carol has a server of her own.
struct World {
    base: String,
    pool: SqlitePool,
    chat: String,
    other: String,
    voice: String,
    alice: (String, String),
    bob: (String, String),
    dave: (String, String),
    carol: (String, String),
    elsewhere: String,
}

async fn world() -> World {
    let (base, pool) = start_server().await;
    let alice = common::create_test_user(&pool, "alice").await;
    let bob = common::create_test_user(&pool, "bob").await;
    let dave = common::create_test_user(&pool, "dave").await;
    let carol = common::create_test_user(&pool, "carol").await;
    let server_id = common::create_test_server(&pool, &alice.0, "Home").await;
    common::add_member(&pool, &bob.0, &server_id, "member").await;
    common::add_member(&pool, &dave.0, &server_id, "member").await;
    let chat = common::create_text_channel(&pool, &server_id, "chat").await;
    let other = common::create_text_channel(&pool, &server_id, "other").await;
    let voice = common::create_voice_channel(&pool, &server_id, "Lounge").await;
    let theirs = common::create_test_server(&pool, &carol.0, "Elsewhere").await;
    let elsewhere = common::create_text_channel(&pool, &theirs, "theirs").await;
    World {
        base,
        pool,
        chat,
        other,
        voice,
        alice,
        bob,
        dave,
        carol,
        elsewhere,
    }
}

impl World {
    /// A connection subscribed to `channels`.
    async fn join(&self, token: &str, channels: &[&str]) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        for channel in channels {
            send_json(
                &mut ws,
                &json!({"type": "join_channel", "channelId": channel}),
            )
            .await;
        }
        drain_messages(&mut ws).await;
        ws
    }

    async fn get(&self, token: Option<&str>, path: &str) -> reqwest::Response {
        let request = reqwest::Client::new().get(format!("{}/api{path}", self.base));
        match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
        .send()
        .await
        .unwrap()
    }

    /// The channels of the server search's results for `query`, as bob.
    async fn search(&self, query: &str) -> Vec<String> {
        let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
            .bind(&self.chat)
            .fetch_one(&self.pool)
            .await
            .unwrap();
        let body: Value = self
            .get(
                Some(&self.bob.1),
                &format!("/servers/{server_id}/messages/search?{query}"),
            )
            .await
            .json()
            .await
            .unwrap();
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["channelId"].as_str().unwrap().to_string())
            .collect()
    }
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|m| m["type"] == kind).collect()
}

/// Sends `content` (with `attachment_ids`) as the connection's user; returns the message.
async fn send(ws: &mut WsStream, channel: &str, content: &str, attachment_ids: &[&str]) -> Value {
    send_json(
        ws,
        &json!({"type": "send_message", "channelId": channel, "content": content, "attachmentIds": attachment_ids}),
    )
    .await;
    let events = drain_messages(ws).await;
    of_type(&events, "message")
        .first()
        .map(|m| (*m).clone())
        .expect("the message comes back")
}

async fn forward(ws: &mut WsStream, message_id: &str, channel: &str) -> Vec<Value> {
    send_json(
        ws,
        &json!({"type": "forward_message", "messageId": message_id, "channelId": channel}),
    )
    .await;
    drain_messages(ws).await
}

/// An image upload of `user`'s, with its file on disk; returns its id.
async fn photo(pool: &SqlitePool, user: &str, bytes: &[u8]) -> String {
    let id = common::create_test_attachment(pool, user, "plan.png", "image/png").await;
    std::fs::write(format!("{}/{id}.png", common::UPLOAD_DIR), bytes).unwrap();
    id
}

/// The forward reaches the destination as a new message by the forwarder: the snapshot holds the
/// original's text as written, `content` the same text with every mention defused (search finds
/// it; it mentions no one), and nobody but the destination's subscribers hears of it.
#[tokio::test]
async fn a_forward_holds_the_original_and_pings_no_one() {
    let w = world().await;
    let mut alice = w.join(&w.alice.1, &[&w.chat]).await;
    let mut bob = w.join(&w.bob.1, &[&w.chat, &w.other]).await;
    let mut dave = w.join(&w.dave.1, &[&w.other]).await;
    let original = send(&mut alice, &w.chat, "@everyone @here the plan, **bold**, ask @bob", &[]).await;
    let original_id = original["message"]["id"].as_str().unwrap();
    drain_messages(&mut bob).await;
    drain_messages(&mut dave).await;

    forward(&mut bob, original_id, &w.other).await;
    let heard = drain_messages(&mut dave).await;
    let forwarded = of_type(&heard, "message");
    assert_eq!(forwarded.len(), 1, "{heard:?}");
    let message = &forwarded[0]["message"];
    assert_eq!(message["channelId"], w.other.as_str());
    assert_eq!(message["senderId"], w.bob.0.as_str());
    assert_eq!(
        message["content"],
        "@\u{2060}everyone @\u{2060}here the plan, **bold**, ask @\u{2060}bob"
    );
    assert_eq!(message["forward"]["messageId"], original_id);
    assert_eq!(message["forward"]["channelId"], w.chat.as_str());
    assert_eq!(message["forward"]["authorId"], w.alice.0.as_str());
    assert_eq!(
        message["forward"]["content"],
        "@everyone @here the plan, **bold**, ask @bob"
    );
    assert_eq!(message["forward"]["createdAt"], original["message"]["createdAt"]);
    // #chat only hears of the original.
    assert!(of_type(&drain_messages(&mut alice).await, "message").is_empty());

    // History brings the snapshot; search finds the forward by its words, but it mentions no one.
    let page: Value = w
        .get(Some(&w.bob.1), &format!("/channels/{}/messages", w.other))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(page["items"][0]["forward"]["authorId"], w.alice.0.as_str());
    let mut found = w.search("q=plan").await;
    found.sort();
    let mut both = vec![w.chat.clone(), w.other.clone()];
    both.sort();
    assert_eq!(found, both);
    assert_eq!(w.search("mentions_username=bob").await, [w.chat.as_str()]);
}

/// The forward's files are its own: new attachments sharing the original's bytes, which it keeps
/// when the original goes, its rows and even its file on disk.
#[tokio::test]
async fn files_are_copied_and_outlive_the_original() {
    let w = world().await;
    let photo_id = photo(&w.pool, &w.alice.0, b"\x89PNG not really").await;
    let mut alice = w.join(&w.alice.1, &[&w.chat]).await;
    let mut bob = w.join(&w.bob.1, &[&w.chat, &w.other]).await;
    let original = send(&mut alice, &w.chat, " ", &[&photo_id]).await;
    let original_id = original["message"]["id"].as_str().unwrap().to_string();
    drain_messages(&mut bob).await;

    let heard = forward(&mut bob, &original_id, &w.other).await;
    let forwarded = of_type(&heard, "message")[0];
    let copy = &forwarded["attachments"][0];
    let copy_id = copy["id"].as_str().unwrap().to_string();
    assert_ne!(copy_id, photo_id);
    assert_eq!(copy["messageId"], forwarded["message"]["id"]);
    assert_eq!((&copy["filename"], &copy["contentType"]), (&json!("plan.png"), &json!("image/png")));
    assert_eq!(forwarded["message"]["forward"]["attachments"][0]["id"], copy_id.as_str());

    // The original goes: its row (with the message) and then its file on disk.
    send_json(
        &mut alice,
        &json!({"type": "delete_message", "messageId": original_id}),
    )
    .await;
    drain_messages(&mut alice).await;
    let path = |id: &str| format!("/files/{id}/plan.png");
    assert_eq!(w.get(None, &path(&photo_id)).await.status(), 404);
    std::fs::remove_file(format!("{}/{photo_id}.png", common::UPLOAD_DIR)).unwrap();

    let res = w.get(None, &path(&copy_id)).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"\x89PNG not really");
}

/// The forwarder must read both channels, the destination a text channel of the same server.
#[tokio::test]
async fn access_is_checked_for_both_channels() {
    let w = world().await;
    let mut alice = w.join(&w.alice.1, &[&w.chat]).await;
    let original = send(&mut alice, &w.chat, "inside", &[]).await;
    let original_id = original["message"]["id"].as_str().unwrap();
    let mut carol = w.join(&w.carol.1, &[&w.elsewhere]).await;
    let mut bob = w.join(&w.bob.1, &[&w.chat, &w.other]).await;

    let refusal = |events: Vec<Value>| {
        assert!(of_type(&events, "message").is_empty(), "{events:?}");
        of_type(&events, "error")[0]["message"].as_str().unwrap().to_string()
    };
    // carol can't read the source.
    assert_eq!(
        refusal(forward(&mut carol, original_id, &w.elsewhere).await),
        "Not a member of this server"
    );
    // bob can't post into carol's server, nor into a room, nor nowhere.
    assert_eq!(
        refusal(forward(&mut bob, original_id, &w.elsewhere).await),
        "Not a member of this server"
    );
    assert_eq!(
        refusal(forward(&mut bob, original_id, &w.voice).await),
        "You can only forward to a text channel"
    );
    assert_eq!(
        refusal(forward(&mut bob, original_id, "no-such-channel").await),
        "Channel not found"
    );
    assert_eq!(
        refusal(forward(&mut bob, "no-such-message", &w.other).await),
        "Message not found"
    );
    let forwards: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE forward IS NOT NULL")
        .fetch_one(&w.pool)
        .await
        .unwrap();
    assert_eq!(forwards, 0);
}

/// A direct message can't be forwarded as a channel message: the server can't read it.
#[tokio::test]
async fn a_dm_message_cannot_be_forwarded_like_a_channel_message() {
    let w = world().await;
    let dm_id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')")
        .bind(&dm_id)
        .bind(&w.alice.0)
        .bind(&w.bob.0)
        .execute(&w.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at) VALUES ('dm1', ?, ?, 'sealed', 1, '')",
    )
    .bind(&dm_id)
    .bind(&w.alice.0)
    .execute(&w.pool)
    .await
    .unwrap();
    let mut bob = w.join(&w.bob.1, &[&w.other]).await;

    let events = forward(&mut bob, "dm1", &w.other).await;
    assert!(of_type(&events, "message").is_empty());
    assert_eq!(
        of_type(&events, "error")[0]["message"],
        "Messages in direct messages can't be forwarded"
    );
}

/// Forwarding a forward keeps the first original's snapshot and reference, with new copies of
/// the files; and a forward can't be edited.
#[tokio::test]
async fn a_forward_of_a_forward_keeps_the_original() {
    let w = world().await;
    let photo_id = photo(&w.pool, &w.alice.0, b"bytes").await;
    let mut alice = w.join(&w.alice.1, &[&w.chat, &w.other]).await;
    let mut bob = w.join(&w.bob.1, &[&w.chat, &w.other]).await;
    let mut dave = w.join(&w.dave.1, &[&w.chat, &w.other]).await;
    let original = send(&mut alice, &w.chat, "first words", &[&photo_id]).await;
    let original_id = original["message"]["id"].as_str().unwrap().to_string();
    drain_messages(&mut bob).await;
    drain_messages(&mut dave).await;

    let first = of_type(&forward(&mut bob, &original_id, &w.other).await, "message")[0].clone();
    drain_messages(&mut dave).await;
    let first_id = first["message"]["id"].as_str().unwrap();
    // The same channel is a destination too.
    let second = of_type(&forward(&mut dave, first_id, &w.other).await, "message")[0].clone();

    let snapshot = &second["message"]["forward"];
    assert_eq!(snapshot["messageId"], original_id.as_str());
    assert_eq!(snapshot["channelId"], w.chat.as_str());
    assert_eq!(snapshot["authorId"], w.alice.0.as_str());
    assert_eq!(snapshot["content"], "first words");
    assert_eq!(second["message"]["senderId"], w.dave.0.as_str());
    let copies = [
        photo_id.as_str(),
        first["attachments"][0]["id"].as_str().unwrap(),
        second["attachments"][0]["id"].as_str().unwrap(),
    ];
    assert!(copies[0] != copies[1] && copies[1] != copies[2] && copies[0] != copies[2]);
    assert_eq!(snapshot["attachments"][0]["id"], copies[2]);

    send_json(
        &mut dave,
        &json!({"type": "edit_message", "messageId": second["message"]["id"], "content": "rewritten"}),
    )
    .await;
    let events = drain_messages(&mut dave).await;
    assert!(of_type(&events, "message_edit").is_empty());
    assert_eq!(
        of_type(&events, "error")[0]["message"],
        "A forwarded message can't be edited"
    );
}

/// A direct message goes into a channel with the account of it the forwarder's app gives (the
/// server can't read it), kept as told: only someone in that DM may, the destination is checked as
/// ever, and the text only as a message's would be. A forward of it stays told.
#[tokio::test]
async fn a_dm_message_goes_into_a_channel_as_the_forwarders_word() {
    let w = world().await;
    let dm_id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')")
        .bind(&dm_id)
        .bind(&w.alice.0)
        .bind(&w.bob.0)
        .execute(&w.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO dm_messages (id, dm_channel_id, sender_id, ciphertext, mls_epoch, created_at) VALUES ('dm1', ?, ?, 'sealed', 1, '')",
    )
    .bind(&dm_id)
    .bind(&w.alice.0)
    .execute(&w.pool)
    .await
    .unwrap();
    let snapshot = json!({
        "authorName": "alice", "content": "@bob meet at 8, **don't** be late",
        "createdAt": "2026-12-06T09:12:00.000Z",
    });
    let forward_dm = |snapshot: Value, channel: &str| {
        json!({"type": "forward_message", "messageId": "dm1", "channelId": channel, "snapshot": snapshot})
    };
    let mut bob = w.join(&w.bob.1, &[&w.other]).await;
    let mut dave = w.join(&w.dave.1, &[&w.other]).await;

    send_json(&mut bob, &forward_dm(snapshot.clone(), &w.other)).await;
    let heard = drain_messages(&mut dave).await;
    let message = &of_type(&heard, "message")[0]["message"];
    assert_eq!(message["senderId"], w.bob.0.as_str());
    assert_eq!(message["content"], "@\u{2060}bob meet at 8, **don't** be late");
    let told = &message["forward"];
    assert_eq!(told["told"], json!({"authorName": "alice"}));
    assert_eq!(told["content"], "@bob meet at 8, **don't** be late");
    assert_eq!(told["createdAt"], "2026-12-06T09:12:00.000Z");
    // What the server does know: which message, in which DM, sent by whom.
    assert_eq!((&told["messageId"], &told["channelId"], &told["authorId"]), (&json!("dm1"), &json!(dm_id), &json!(w.alice.0)));
    assert!(told.get("attachments").is_none() && told.get("embeds").is_none());
    drain_messages(&mut bob).await;

    let refusal = |events: Vec<Value>| {
        assert!(of_type(&events, "message").is_empty(), "{events:?}");
        of_type(&events, "error")[0]["message"].as_str().unwrap().to_string()
    };
    // dave isn't in that DM: to him it doesn't exist.
    send_json(&mut dave, &forward_dm(snapshot.clone(), &w.other)).await;
    assert_eq!(refusal(drain_messages(&mut dave).await), "Message not found");
    // Without the app's account of it there's nothing to forward.
    send_json(&mut bob, &json!({"type": "forward_message", "messageId": "dm1", "channelId": w.other})).await;
    assert_eq!(refusal(drain_messages(&mut bob).await), "Messages in direct messages can't be forwarded");
    // The destination is checked as for any forward, and the account must fit in a message.
    send_json(&mut bob, &forward_dm(snapshot.clone(), &w.elsewhere)).await;
    assert_eq!(refusal(drain_messages(&mut bob).await), "Not a member of this server");
    for bad in [
        json!({"authorName": "alice", "content": "", "createdAt": "2026-12-06T09:12:00Z"}),
        json!({"authorName": " ", "content": "hi", "createdAt": "2026-12-06T09:12:00Z"}),
        json!({"authorName": "alice", "content": "hi", "createdAt": "yesterday"}),
        json!({"authorName": "alice", "content": "x".repeat(9000), "createdAt": "2026-12-06T09:12:00Z"}),
    ] {
        send_json(&mut bob, &forward_dm(bad, &w.other)).await;
        assert_eq!(refusal(drain_messages(&mut bob).await), "That message can't be forwarded");
    }

    // Forwarded on from the channel, it stays the forwarder's word, with its first teller's account.
    let first_id = message["id"].as_str().unwrap();
    send_json(
        &mut dave,
        &json!({"type": "forward_message", "messageId": first_id, "channelId": w.chat}),
    )
    .await;
    assert!(of_type(&drain_messages(&mut dave).await, "error").is_empty());
    let again: Value = sqlx::query_scalar("SELECT forward FROM messages WHERE channel_id = ? AND sender_id = ?")
        .bind(&w.chat)
        .bind(&w.dave.0)
        .fetch_one(&w.pool)
        .await
        .map(|json: String| serde_json::from_str(&json).unwrap())
        .unwrap();
    assert_eq!(again["told"], json!({"authorName": "alice"}));
    assert_eq!(again["messageId"], "dm1");
}
