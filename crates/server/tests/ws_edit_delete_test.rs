//! Messages over the gateway: sending, editing, deleting, typing and who hears of them.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// alice's server with a text channel bob belongs to as well.
struct Channel {
    base: String,
    pool: SqlitePool,
    server_id: String,
    id: String,
    alice: (String, String),
    bob: (String, String),
}

async fn channel() -> Channel {
    let (base, pool) = start_server().await;
    let alice = common::create_test_user(&pool, "alice").await;
    let bob = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice.0, "TestServer").await;
    common::add_member(&pool, &bob.0, &server_id, "member").await;
    let id = common::create_text_channel(&pool, &server_id, "test-channel").await;
    Channel {
        base,
        pool,
        server_id,
        id,
        alice,
        bob,
    }
}

impl Channel {
    /// A connection that has joined the channel.
    async fn join(&self, token: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        send_json(
            &mut ws,
            &json!({"type": "join_channel", "channelId": self.id}),
        )
        .await;
        drain_messages(&mut ws).await;
        ws
    }

    /// The text the search index holds for the message.
    async fn indexed(&self, message_id: &str) -> Vec<String> {
        sqlx::query_scalar("SELECT plaintext FROM messages_fts WHERE message_id = ?")
            .bind(message_id)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    /// A message by `sender_id` in the channel, in the search index too.
    async fn message_by(&self, message_id: &str, sender_id: &str) {
        sqlx::query(
            "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'words', '')",
        )
        .bind(message_id)
        .bind(&self.id)
        .bind(sender_id)
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, 'words')")
            .bind(message_id)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn content(&self, message_id: &str) -> Option<String> {
        sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
            .bind(message_id)
            .fetch_optional(&self.pool)
            .await
            .unwrap()
    }
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|m| m["type"] == kind).collect()
}

/// A message is stored and indexed, and its edits and deletion reach the channel and the search
/// index: one row with the current text, none once deleted.
#[tokio::test]
async fn a_message_is_sent_edited_and_deleted() {
    let c = channel().await;
    let mut ws = c.join(&c.alice.1).await;

    send_json(
        &mut ws,
        &json!({"type": "send_message", "channelId": c.id, "content": "original words", "attachmentIds": []}),
    )
    .await;
    let events = drain_messages(&mut ws).await;
    let sent = of_type(&events, "message");
    let id = sent[0]["message"]["id"].as_str().unwrap().to_string();
    assert_eq!(c.indexed(&id).await, ["original words"]);

    send_json(
        &mut ws,
        &json!({"type": "edit_message", "messageId": id, "content": "edited words"}),
    )
    .await;
    assert_eq!(
        of_type(&drain_messages(&mut ws).await, "message_edit").len(),
        1
    );
    assert_eq!(c.indexed(&id).await, ["edited words"]);

    send_json(&mut ws, &json!({"type": "delete_message", "messageId": id})).await;
    assert_eq!(
        of_type(&drain_messages(&mut ws).await, "message_delete").len(),
        1
    );
    assert!(c.indexed(&id).await.is_empty());
    assert_eq!(c.content(&id).await, None);
}

/// A member edits and deletes only their own messages.
#[tokio::test]
async fn only_the_author_edits_or_deletes_a_message() {
    let c = channel().await;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES ('m1', ?, ?, 'alice msg', '')",
    )
    .bind(&c.id)
    .bind(&c.alice.0)
    .execute(&c.pool)
    .await
    .unwrap();
    let mut bob = c.join(&c.bob.1).await;

    for event in [
        json!({"type": "edit_message", "messageId": "m1", "content": "hacked"}),
        json!({"type": "delete_message", "messageId": "m1"}),
    ] {
        send_json(&mut bob, &event).await;
        assert_eq!(
            of_type(&drain_messages(&mut bob).await, "error").len(),
            1,
            "{event}"
        );
    }
    assert_eq!(c.content("m1").await.as_deref(), Some("alice msg"));
}

/// The owner and the admins of a channel's server delete anyone's message there: it goes for
/// everyone in the channel and leaves the search index. Its text stays its author's to edit.
#[tokio::test]
async fn admins_delete_anyones_message_but_do_not_edit_it() {
    let c = channel().await;
    let carol = common::create_test_user(&c.pool, "carol").await;
    common::add_member(&c.pool, &carol.0, &c.server_id, "admin").await;
    c.message_by("m1", &c.bob.0).await;
    c.message_by("m2", &c.bob.0).await;
    let mut alice = c.join(&c.alice.1).await;
    let mut bob = c.join(&c.bob.1).await;
    let mut carol_ws = c.join(&carol.1).await;

    send_json(
        &mut carol_ws,
        &json!({"type": "edit_message", "messageId": "m1", "content": "rewritten"}),
    )
    .await;
    assert_eq!(
        of_type(&drain_messages(&mut carol_ws).await, "error").len(),
        1
    );
    assert_eq!(c.content("m1").await.as_deref(), Some("words"));

    // An admin, then the owner.
    for (deleter, id) in [(&mut carol_ws, "m1"), (&mut alice, "m2")] {
        send_json(deleter, &json!({"type": "delete_message", "messageId": id})).await;
        let deleted = of_type(&drain_messages(&mut bob).await, "message_delete")
            .iter()
            .map(|m| m["messageId"].clone())
            .collect::<Vec<_>>();
        assert_eq!(deleted, [json!(id)]);
        assert_eq!(c.content(id).await, None);
        assert!(c.indexed(id).await.is_empty());
    }
}

/// Being an admin of another server doesn't count: a member here deletes only their own.
#[tokio::test]
async fn an_admin_elsewhere_deletes_only_their_own_messages_here() {
    let c = channel().await;
    let dave = common::create_test_user(&c.pool, "dave").await;
    common::add_member(&c.pool, &dave.0, &c.server_id, "member").await;
    common::create_test_server(&c.pool, &dave.0, "Daves").await;
    c.message_by("m1", &c.bob.0).await;
    let mut dave_ws = c.join(&dave.1).await;

    send_json(
        &mut dave_ws,
        &json!({"type": "delete_message", "messageId": "m1"}),
    )
    .await;
    assert_eq!(
        of_type(&drain_messages(&mut dave_ws).await, "error").len(),
        1
    );
    assert_eq!(c.content("m1").await.as_deref(), Some("words"));
}

/// Typing reaches the others in the channel, not the typist; leaving the channel stops its
/// messages.
#[tokio::test]
async fn typing_and_leaving() {
    let c = channel().await;
    let mut alice = c.join(&c.alice.1).await;
    let mut bob = c.join(&c.bob.1).await;

    for (kind, active) in [("typing_start", true), ("typing_stop", false)] {
        send_json(&mut alice, &json!({"type": kind, "channelId": c.id})).await;
        let typing = of_type(&drain_messages(&mut bob).await, "typing")
            .iter()
            .map(|m| m["active"].clone())
            .collect::<Vec<_>>();
        assert_eq!(typing, [json!(active)]);
        assert!(of_type(&drain_messages(&mut alice).await, "typing").is_empty());
    }

    send_json(
        &mut bob,
        &json!({"type": "leave_channel", "channelId": c.id}),
    )
    .await;
    drain_messages(&mut bob).await;
    send_json(
        &mut alice,
        &json!({"type": "send_message", "channelId": c.id, "content": "should not reach bob"}),
    )
    .await;
    assert_eq!(
        of_type(&drain_messages(&mut alice).await, "message").len(),
        1
    );
    assert!(of_type(&drain_messages(&mut bob).await, "message").is_empty());
}

/// Desktop releases from before calls used MLS ask for the old per-server voice key when they
/// start. The server no longer knows those messages; it ignores them and the connection carries on.
#[tokio::test]
async fn old_server_key_messages_are_ignored() {
    let c = channel().await;
    let mut ws = c.join(&c.alice.1).await;
    for event in [
        json!({"type": "request_server_key", "serverId": "s"}),
        json!({"type": "share_server_key", "serverId": "s", "userId": c.alice.0, "encryptedKey": "k"}),
        json!({"type": "send_message", "channelId": c.id, "content": "still here"}),
    ] {
        send_json(&mut ws, &event).await;
    }
    let events = drain_messages(&mut ws).await;
    assert!(of_type(&events, "message")
        .iter()
        .any(|m| m["message"]["content"] == "still here"));
    assert!(!events
        .iter()
        .any(|m| m["type"].as_str().unwrap_or("").starts_with("server_key")));
}

/// A reaction is stored once however often it is sent, and its adding and removal reach the
/// channel.
#[tokio::test]
async fn reactions_are_stored_once_and_broadcast() {
    let c = channel().await;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES ('m1', ?, ?, 'hello', '')",
    )
    .bind(&c.id)
    .bind(&c.alice.0)
    .execute(&c.pool)
    .await
    .unwrap();
    let mut ws = c.join(&c.alice.1).await;
    let count = || async {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM reactions WHERE message_id = 'm1'")
            .fetch_one(&c.pool)
            .await
            .unwrap()
    };

    for _ in 0..2 {
        send_json(
            &mut ws,
            &json!({"type": "add_reaction", "messageId": "m1", "emoji": "🎉"}),
        )
        .await;
    }
    assert_eq!(
        of_type(&drain_messages(&mut ws).await, "reaction_add").len(),
        1
    );
    assert_eq!(count().await, 1);

    send_json(
        &mut ws,
        &json!({"type": "remove_reaction", "messageId": "m1", "emoji": "🎉"}),
    )
    .await;
    assert_eq!(
        of_type(&drain_messages(&mut ws).await, "reaction_remove").len(),
        1
    );
    assert_eq!(count().await, 0);
}
