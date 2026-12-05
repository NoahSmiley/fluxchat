mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::Value;
use sqlx::SqlitePool;

/// alice's server with a text channel: her id and token, the server's id and the channel's.
async fn setup() -> (TestServer, SqlitePool, String, String, String, String) {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "Test").await;
    let channel_id = common::create_text_channel(&pool, &server_id, "chat").await;
    (server, pool, user_id, token, server_id, channel_id)
}

/// A message, indexed for search as sent messages are, at `created_at`.
async fn message_at(
    pool: &SqlitePool,
    channel_id: &str,
    sender_id: &str,
    content: &str,
    created_at: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(channel_id)
    .bind(sender_id)
    .bind(content)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&id)
        .bind(content)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn message(pool: &SqlitePool, channel_id: &str, sender_id: &str, content: &str) -> String {
    let now = chrono::Utc::now().to_rfc3339();
    message_at(pool, channel_id, sender_id, content, &now).await
}

async fn get(server: &TestServer, token: &str, path: &str) -> Value {
    let res = server.get(path).authorization_bearer(token).await;
    res.assert_status_ok();
    res.json()
}

fn contents(body: &Value) -> Vec<&str> {
    let items = body["items"].as_array().unwrap();
    items
        .iter()
        .map(|m| m["content"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn messages_come_in_pages_to_members_only() {
    let (server, pool, user_id, token, _, channel_id) = setup().await;
    let path = format!("/api/channels/{channel_id}/messages");
    let body = get(&server, &token, &path).await;
    assert!(contents(&body).is_empty());
    assert_eq!(body["hasMore"], false);

    for i in 0..5 {
        let at = format!("2026-01-0{}T00:00:00Z", i + 1);
        message_at(&pool, &channel_id, &user_id, &format!("msg {i}"), &at).await;
    }
    let body = get(&server, &token, &format!("{path}?limit=3")).await;
    assert_eq!(contents(&body), ["msg 2", "msg 3", "msg 4"]);
    assert_eq!(body["hasMore"], true);
    // The cursor leads to the older messages, oldest first.
    let older = format!("{path}?limit=3&cursor={}", body["cursor"].as_str().unwrap());
    let body = get(&server, &token, &older).await;
    assert_eq!(contents(&body), ["msg 0", "msg 1"]);
    assert_eq!(body["hasMore"], false);

    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    server
        .get(&path)
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn search_messages_fts() {
    let (server, pool, user_id, token, _, channel_id) = setup().await;
    message(&pool, &channel_id, &user_id, "hello world").await;
    message(&pool, &channel_id, &user_id, "goodbye world").await;
    message(&pool, &channel_id, &user_id, "testing 123").await;

    let path = format!("/api/channels/{channel_id}/messages/search?q=hello");
    assert_eq!(
        contents(&get(&server, &token, &path).await),
        ["hello world"]
    );
}

#[tokio::test]
async fn search_matches_words_with_apostrophes() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    message(&pool, &channel_id, &user_id, "I don't know").await;
    message(&pool, &channel_id, &user_id, "unrelated").await;

    for path in [
        format!("/api/channels/{channel_id}/messages/search?q=don't"),
        format!("/api/servers/{server_id}/messages/search?q=don't"),
    ] {
        assert_eq!(
            contents(&get(&server, &token, &path).await),
            ["I don't know"],
            "{path}"
        );
    }

    // Terms with nothing searchable in them are dropped rather than sent to FTS.
    let path = format!("/api/channels/{channel_id}/messages/search?q=%27+%21%21");
    assert!(contents(&get(&server, &token, &path).await).is_empty());
}

async fn indexed(pool: &SqlitePool, message_id: &str) -> bool {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM messages_fts WHERE message_id = ?)")
        .bind(message_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Deleting a channel takes its messages out of the search index too, with those of the
/// channels under it (a category's), and leaves other channels' messages searchable.
#[tokio::test]
async fn deleting_a_channel_takes_its_messages_out_of_search() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    for (id, kind, parent) in [("cat", "category", None), ("child", "text", Some("cat"))] {
        sqlx::query(
            "INSERT INTO channels (id, server_id, name, type, parent_id, position, created_at) VALUES (?, ?, ?, ?, ?, 1, '')",
        )
        .bind(id)
        .bind(&server_id)
        .bind(kind)
        .bind(kind)
        .bind(parent)
        .execute(&pool)
        .await
        .unwrap();
    }
    let gone = message(&pool, "child", &user_id, "needle in the old channel").await;
    let kept = message(&pool, &channel_id, &user_id, "needle that stays").await;

    server
        .delete(&format!("/api/servers/{server_id}/channels/cat"))
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);

    assert!(!indexed(&pool, &gone).await);
    assert!(indexed(&pool, &kept).await);
    let path = format!("/api/servers/{server_id}/messages/search?q=needle");
    assert_eq!(
        contents(&get(&server, &token, &path).await),
        ["needle that stays"]
    );
}

/// Index rows whose message is gone, as deleted channels used to leave, never come back from
/// search (db_test checks they are cleared once at startup).
#[tokio::test]
async fn search_skips_index_rows_of_messages_that_are_gone() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    message(&pool, &channel_id, &user_id, "needle here").await;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('gone', 'needle gone')")
        .execute(&pool)
        .await
        .unwrap();

    for path in [
        format!("/api/channels/{channel_id}/messages/search?q=needle"),
        format!("/api/servers/{server_id}/messages/search?q=needle"),
    ] {
        assert_eq!(
            contents(&get(&server, &token, &path).await),
            ["needle here"],
            "{path}"
        );
    }
}

/// The `_` in a username is no wildcard: mentions of rob_003 aren't mentions of robx003.
#[tokio::test]
async fn mentions_filter_takes_underscores_literally() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    message(&pool, &channel_id, &user_id, "ping @rob_003").await;
    message(&pool, &channel_id, &user_id, "ping @robx003").await;
    message(&pool, &channel_id, &user_id, "100% sure, @robx003").await;

    for (username, expected) in [
        ("rob_003", vec!["ping @rob_003"]),
        ("robx003", vec!["100% sure, @robx003", "ping @robx003"]),
        ("%", vec![]),
    ] {
        let res = server
            .get(&format!("/api/servers/{server_id}/messages/search"))
            .add_query_param("mentions_username", username)
            .authorization_bearer(&token)
            .await;
        let body: Value = res.json();
        let mut found = contents(&body);
        found.sort();
        assert_eq!(found, expected, "mentions:{username}");
    }
}

#[tokio::test]
async fn search_server_messages_with_sender_filter() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    common::add_member(&pool, &bob_id, &server_id, "member").await;
    message(&pool, &channel_id, &user_id, "alice's message").await;
    message(&pool, &channel_id, &bob_id, "bob's message").await;

    let path = format!("/api/servers/{server_id}/messages/search?sender_id={bob_id}");
    assert_eq!(
        contents(&get(&server, &token, &path).await),
        ["bob's message"]
    );
}

/// Reactions are read only by members of the server the message was sent in, as the messages
/// themselves are; belonging to another server is not enough.
#[tokio::test]
async fn reactions_go_to_members_of_the_messages_server() {
    let (server, pool, user_id, token, _, channel_id) = setup().await;
    let msg_id = message(&pool, &channel_id, &user_id, "react to me").await;
    sqlx::query(
        "INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES ('r1', ?, ?, '👍', '')",
    )
    .bind(&msg_id)
    .bind(&user_id)
    .execute(&pool)
    .await
    .unwrap();
    let reactions = format!("/api/messages/reactions?ids={msg_id}");
    let body = get(&server, &token, &reactions).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["emoji"], "👍");
    assert_eq!(body[0]["messageId"], msg_id.as_str());

    // Someone in a server of their own, with a message there.
    let (outsider_id, outsider) = common::create_test_user(&pool, "outsider").await;
    let other_server = common::create_test_server(&pool, &outsider_id, "Elsewhere").await;
    let other_channel = common::create_text_channel(&pool, &other_server, "theirs").await;
    let own_msg = message(&pool, &other_channel, &outsider_id, "mine").await;
    for ids in [msg_id.clone(), format!("{own_msg},{msg_id}")] {
        server
            .get(&format!("/api/messages/reactions?ids={ids}"))
            .authorization_bearer(&outsider)
            .await
            .assert_status(StatusCode::FORBIDDEN);
    }

    // Their own messages, and ids of messages that are gone, still answer.
    let path = format!("/api/messages/reactions?ids={own_msg},deleted-message");
    assert_eq!(get(&server, &outsider, &path).await, Value::Array(vec![]));
}
