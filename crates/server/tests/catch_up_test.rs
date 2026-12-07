//! Catching up on a channel (`GET /api/channels/{id}/messages?after=`) and fetching one message
//! (`GET /api/messages/{id}`), as the phone does after a reconnect and for a notification.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// alice owns a server with a text channel; bob doesn't belong to it.
struct Setup {
    server: TestServer,
    pool: SqlitePool,
    alice: (String, String),
    bob: (String, String),
    channel: String,
}

async fn setup() -> Setup {
    let (server, pool) = common::setup().await;
    let alice = common::create_test_user(&pool, "alice").await;
    let bob = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &alice.0, "Test").await;
    let channel = common::create_text_channel(&pool, &server_id, "chat").await;
    Setup {
        server,
        pool,
        alice,
        bob,
        channel,
    }
}

/// The time of the `i`th message in a test: a second apart.
fn at(i: usize) -> String {
    let base = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00+00:00").unwrap();
    (base + chrono::Duration::seconds(i as i64)).to_rfc3339()
}

async fn message_at(
    pool: &SqlitePool,
    channel: &str,
    sender: &str,
    content: &str,
    created_at: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(channel)
    .bind(sender)
    .bind(content)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
    id
}

fn contents(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["content"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn after_gives_what_came_since_oldest_first_in_pages_of_100() {
    let s = setup().await;
    for i in 0..160 {
        message_at(&s.pool, &s.channel, &s.alice.0, &format!("m{i}"), &at(i)).await;
    }
    let reacted = message_at(&s.pool, &s.channel, &s.alice.0, "m160", &at(160)).await;
    sqlx::query("INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES ('r1', ?, ?, '+1', ?)")
        .bind(&reacted)
        .bind(&s.alice.0)
        .bind(at(161))
        .execute(&s.pool)
        .await
        .unwrap();
    let path = format!("/api/channels/{}/messages", s.channel);

    // Everything after m9: m10..m109, then the rest.
    let first: Value = s
        .server
        .get(&path)
        .add_query_param("after", at(9))
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    let wanted: Vec<String> = (10..110).map(|i| format!("m{i}")).collect();
    assert_eq!(contents(&first), wanted);
    assert_eq!(first["hasMore"], true);
    assert_eq!(first["cursor"], json!(at(109)));
    assert_eq!(first["reactions"], json!([]));

    let rest: Value = s
        .server
        .get(&path)
        .add_query_param("after", first["cursor"].as_str().unwrap())
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    let wanted: Vec<String> = (110..161).map(|i| format!("m{i}")).collect();
    assert_eq!(contents(&rest), wanted);
    assert_eq!(rest["hasMore"], false);
    assert_eq!(rest["cursor"], json!(at(160)));
    assert_eq!(rest["reactions"][0]["messageId"], json!(reacted));

    // Caught up: nothing newer.
    let none: Value = s
        .server
        .get(&path)
        .add_query_param("after", at(160))
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    assert_eq!(
        none,
        json!({"items": [], "cursor": null, "hasMore": false, "reactions": []})
    );

    // History by cursor is as it was: the newest 50.
    let newest: Value = s
        .server
        .get(&path)
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    assert_eq!(contents(&newest).len(), 50);
    assert_eq!(newest["cursor"], json!(at(111)));
}

#[tokio::test]
async fn after_and_cursor_together_are_refused() {
    let s = setup().await;
    let path = format!("/api/channels/{}/messages", s.channel);
    s.server
        .get(&path)
        .add_query_param("after", at(1))
        .add_query_param("cursor", at(5))
        .authorization_bearer(&s.alice.1)
        .await
        .assert_status(StatusCode::BAD_REQUEST);
    // Only the channel's members catch up.
    s.server
        .get(&path)
        .add_query_param("after", at(1))
        .authorization_bearer(&s.bob.1)
        .await
        .assert_status(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn one_message_comes_with_its_reactions_channel_and_sender() {
    let s = setup().await;
    sqlx::query(r#"UPDATE "user" SET image = '/api/profile-images/abc.png' WHERE id = ?"#)
        .bind(&s.alice.0)
        .execute(&s.pool)
        .await
        .unwrap();
    let id = message_at(&s.pool, &s.channel, &s.alice.0, "see this", &at(1)).await;
    let attachment =
        common::create_test_attachment(&s.pool, &s.alice.0, "a.png", "image/png").await;
    sqlx::query("UPDATE attachments SET message_id = ? WHERE id = ?")
        .bind(&id)
        .bind(&attachment)
        .execute(&s.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES ('r1', ?, ?, '+1', ?)")
        .bind(&id)
        .bind(&s.alice.0)
        .bind(at(2))
        .execute(&s.pool)
        .await
        .unwrap();

    let res = s
        .server
        .get(&format!("/api/messages/{id}"))
        .authorization_bearer(&s.alice.1)
        .await;
    res.assert_status_ok();
    let body: Value = res.json();
    assert_eq!(
        body["message"],
        json!({"id": id, "channelId": s.channel, "senderId": s.alice.0, "content": "see this",
               "createdAt": at(1), "editedAt": null, "attachments": [{
                   "id": attachment, "messageId": id, "uploaderId": s.alice.0, "filename": "a.png",
                   "contentType": "image/png", "size": 1024,
                   "createdAt": body["message"]["attachments"][0]["createdAt"]}]})
    );
    assert_eq!(body["reactions"].as_array().unwrap().len(), 1);
    assert_eq!(body["reactions"][0]["emoji"], "+1");
    assert_eq!(body["channel"], json!({"id": s.channel, "name": "chat"}));
    assert_eq!(
        body["sender"],
        json!({"id": s.alice.0, "username": "alice",
               "image": "http://localhost:3001/api/profile-images/abc.png"})
    );
}

#[tokio::test]
async fn a_message_outside_your_channels_is_not_found() {
    let s = setup().await;
    let id = message_at(&s.pool, &s.channel, &s.alice.0, "private", &at(1)).await;
    for path in [
        format!("/api/messages/{id}"),
        "/api/messages/no-such-message".to_string(),
    ] {
        let res = s.server.get(&path).authorization_bearer(&s.bob.1).await;
        res.assert_status(StatusCode::NOT_FOUND);
    }
    s.server
        .get("/api/messages/no-such-message")
        .authorization_bearer(&s.alice.1)
        .await
        .assert_status(StatusCode::NOT_FOUND);
    // The reactions route beside it is unchanged.
    s.server
        .get("/api/messages/reactions")
        .add_query_param("ids", &id)
        .authorization_bearer(&s.alice.1)
        .await
        .assert_status_ok();
}

/// Catching up and one message show a poll as the reader may see it and the thread a message
/// started, as history does.
#[tokio::test]
async fn catching_up_brings_polls_and_threads_as_history_does() {
    let s = setup().await;
    let starter = message_at(&s.pool, &s.channel, &s.alice.0, "plan", &at(1)).await;
    let thread: Value = s
        .server
        .post(&format!("/api/channels/{}/threads", s.channel))
        .authorization_bearer(&s.alice.1)
        .json(&json!({"messageId": starter}))
        .await
        .json();
    let poll = flux_server::polls::NewPoll {
        question: "Lunch?".into(),
        answers: vec!["Yes".into(), "No".into()],
        multi: false,
        duration_hours: Some(4),
        duration_seconds: None,
    }
    .validate(false)
    .unwrap();
    let poll_id = uuid::Uuid::new_v4().to_string();
    flux_server::polls::create(
        &s.pool,
        poll_id.clone(),
        s.channel.clone(),
        s.alice.0.clone(),
        poll,
    )
    .await
    .unwrap();
    let path = format!("/api/channels/{}/messages", s.channel);

    let page: Value = s
        .server
        .get(&path)
        .add_query_param("after", at(0))
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    let items = page["items"].as_array().unwrap();
    let with_thread = items.iter().find(|m| m["id"] == json!(starter)).unwrap();
    assert_eq!(with_thread["thread"]["id"], thread["id"]);
    let polled = items.iter().find(|m| m["id"] == json!(poll_id)).unwrap();
    assert_eq!(polled["poll"]["question"], "Lunch?");

    let one: Value = s
        .server
        .get(&format!("/api/messages/{poll_id}"))
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    assert_eq!(one["message"]["poll"]["answers"], json!(["Yes", "No"]));
    let one: Value = s
        .server
        .get(&format!("/api/messages/{starter}"))
        .authorization_bearer(&s.alice.1)
        .await
        .json();
    assert_eq!(one["message"]["thread"]["id"], thread["id"]);

    // Catching up goes alone: not with a jump back either.
    s.server
        .get(&path)
        .add_query_param("after", at(0))
        .add_query_param("back_to", at(1))
        .authorization_bearer(&s.alice.1)
        .await
        .assert_status(StatusCode::BAD_REQUEST);
}
