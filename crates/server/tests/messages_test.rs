mod common;

use axum::http::StatusCode;
use axum_test::TestServer;

async fn setup_with_channel() -> (TestServer, sqlx::SqlitePool, String, String, String, String) {
    let pool = common::setup_test_db().await;
    let app = common::create_test_app(pool.clone());
    let server = TestServer::new(app).unwrap();

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let server_id = uuid::Uuid::new_v4().to_string();
    let channel_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();

    sqlx::query(
        "INSERT INTO servers (id, name, owner_id, invite_code, created_at) VALUES (?, 'Test', ?, 'inv', ?)",
    )
    .bind(&server_id)
    .bind(&user_id)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO memberships (user_id, server_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
    )
    .bind(&user_id)
    .bind(&server_id)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, position, created_at) VALUES (?, ?, 'general', 'text', 0, ?)",
    )
    .bind(&channel_id)
    .bind(&server_id)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    (server, pool, user_id, token, server_id, channel_id)
}

async fn insert_message(
    pool: &sqlx::SqlitePool,
    channel_id: &str,
    sender_id: &str,
    content: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(channel_id)
    .bind(sender_id)
    .bind(content)
    .bind(&now)
    .execute(pool)
    .await
    .unwrap();

    // Also insert into FTS index
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&id)
        .bind(content)
        .execute(pool)
        .await
        .unwrap();

    id
}

#[tokio::test]
async fn list_messages_empty_channel() {
    let (server, _pool, _user_id, token, _server_id, channel_id) = setup_with_channel().await;

    let res = server
        .get(&format!("/api/channels/{}/messages", channel_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["items"].as_array().unwrap().len(), 0);
    assert_eq!(body["hasMore"], false);
}

#[tokio::test]
async fn list_messages_with_pagination() {
    let (server, pool, user_id, token, _server_id, channel_id) = setup_with_channel().await;

    // Insert messages (more than default limit to test pagination logic)
    for i in 0..5 {
        insert_message(&pool, &channel_id, &user_id, &format!("msg {}", i)).await;
        // Small delay to ensure distinct timestamps
        tokio::time::sleep(tokio::time::Duration::from_millis(10)).await;
    }

    let res = server
        .get(&format!("/api/channels/{}/messages?limit=3", channel_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(body["hasMore"], true);
    let cursor = body["cursor"].as_str().unwrap();

    // The cursor leads to the older messages, oldest first.
    let res = server
        .get(&format!("/api/channels/{}/messages", channel_id))
        .add_query_param("limit", 3)
        .add_query_param("cursor", cursor)
        .authorization_bearer(&token)
        .await;
    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let contents: Vec<&str> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["content"].as_str().unwrap())
        .collect();
    assert_eq!(contents, ["msg 0", "msg 1"]);
    assert_eq!(body["hasMore"], false);
}

#[tokio::test]
async fn list_messages_non_member_returns_403() {
    let (server, pool, _user_id, _token, _server_id, channel_id) = setup_with_channel().await;

    let (_, outsider_token) = common::create_test_user(&pool, "outsider").await;

    let res = server
        .get(&format!("/api/channels/{}/messages", channel_id))
        .authorization_bearer(&outsider_token)
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn search_messages_fts() {
    let (server, pool, user_id, token, _server_id, channel_id) = setup_with_channel().await;

    insert_message(&pool, &channel_id, &user_id, "hello world").await;
    insert_message(&pool, &channel_id, &user_id, "goodbye world").await;
    insert_message(&pool, &channel_id, &user_id, "testing 123").await;

    let res = server
        .get(&format!(
            "/api/channels/{}/messages/search?q=hello",
            channel_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["content"], "hello world");
}

#[tokio::test]
async fn search_matches_words_with_apostrophes() {
    let (server, pool, user_id, token, server_id, channel_id) = setup_with_channel().await;
    insert_message(&pool, &channel_id, &user_id, "I don't know").await;
    insert_message(&pool, &channel_id, &user_id, "unrelated").await;

    for path in [
        format!("/api/channels/{channel_id}/messages/search?q=don't"),
        format!("/api/servers/{server_id}/messages/search?q=don't"),
    ] {
        let res = server.get(&path).authorization_bearer(&token).await;
        res.assert_status_ok();
        let items = res.json::<serde_json::Value>()["items"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(items.len(), 1, "{path}");
        assert_eq!(items[0]["content"], "I don't know");
    }

    // Terms with nothing searchable in them are dropped rather than sent to FTS.
    let res = server
        .get(&format!(
            "/api/channels/{channel_id}/messages/search?q=%27+%21%21"
        ))
        .authorization_bearer(&token)
        .await;
    res.assert_status_ok();
    assert!(res.json::<serde_json::Value>()["items"]
        .as_array()
        .unwrap()
        .is_empty());
}

async fn indexed(pool: &sqlx::SqlitePool, message_id: &str) -> bool {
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
    let (server, pool, user_id, token, server_id, channel_id) = setup_with_channel().await;
    let category = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    for (id, kind, parent) in [
        (&category, "category", None),
        (&child, "text", Some(&category)),
    ] {
        sqlx::query(
            "INSERT INTO channels (id, server_id, name, type, parent_id, position, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
        )
        .bind(id)
        .bind(&server_id)
        .bind(kind)
        .bind(kind)
        .bind(parent)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();
    }
    let gone = insert_message(&pool, &child, &user_id, "needle in the old channel").await;
    let kept = insert_message(&pool, &channel_id, &user_id, "needle that stays").await;

    server
        .delete(&format!("/api/servers/{server_id}/channels/{category}"))
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);

    assert!(!indexed(&pool, &gone).await);
    assert!(indexed(&pool, &kept).await);
    let res = server
        .get(&format!(
            "/api/servers/{server_id}/messages/search?q=needle"
        ))
        .authorization_bearer(&token)
        .await;
    res.assert_status_ok();
    let items = res.json::<serde_json::Value>()["items"].clone();
    assert_eq!(items.as_array().unwrap().len(), 1);
    assert_eq!(items[0]["id"], kept);
}

/// Index rows whose message is gone, as deleted channels used to leave, never come back from
/// search (db_test checks they are cleared once at startup).
#[tokio::test]
async fn search_skips_index_rows_of_messages_that_are_gone() {
    let (server, pool, user_id, token, server_id, channel_id) = setup_with_channel().await;
    insert_message(&pool, &channel_id, &user_id, "needle here").await;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('gone', 'needle gone')")
        .execute(&pool)
        .await
        .unwrap();

    for path in [
        format!("/api/channels/{channel_id}/messages/search?q=needle"),
        format!("/api/servers/{server_id}/messages/search?q=needle"),
    ] {
        let res = server.get(&path).authorization_bearer(&token).await;
        res.assert_status_ok();
        let items = res.json::<serde_json::Value>()["items"].clone();
        assert_eq!(items.as_array().unwrap().len(), 1, "{path}");
        assert_eq!(items[0]["content"], "needle here");
    }
}

/// The `_` in a username is no wildcard: mentions of rob_003 aren't mentions of robx003.
#[tokio::test]
async fn mentions_filter_takes_underscores_literally() {
    let (server, pool, user_id, token, server_id, channel_id) = setup_with_channel().await;
    insert_message(&pool, &channel_id, &user_id, "ping @rob_003").await;
    insert_message(&pool, &channel_id, &user_id, "ping @robx003").await;
    insert_message(&pool, &channel_id, &user_id, "100% sure, @robx003").await;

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
        res.assert_status_ok();
        let mut contents: Vec<String> = res.json::<serde_json::Value>()["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["content"].as_str().unwrap().to_string())
            .collect();
        contents.sort();
        assert_eq!(contents, expected, "mentions:{username}");
    }
}

#[tokio::test]
async fn search_server_messages_with_sender_filter() {
    let (server, pool, user_id, token, server_id, channel_id) = setup_with_channel().await;

    let (user2_id, _) = common::create_test_user(&pool, "bob").await;

    // Add user2 as member
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO memberships (user_id, server_id, role, joined_at) VALUES (?, ?, 'member', ?)",
    )
    .bind(&user2_id)
    .bind(&server_id)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    insert_message(&pool, &channel_id, &user_id, "alice's message").await;
    insert_message(&pool, &channel_id, &user2_id, "bob's message").await;

    let res = server
        .get(&format!(
            "/api/servers/{}/messages/search?sender_id={}",
            server_id, user2_id
        ))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["senderId"], user2_id);
}

#[tokio::test]
async fn get_reactions_for_messages() {
    let (server, pool, user_id, token, _server_id, channel_id) = setup_with_channel().await;

    let msg_id = insert_message(&pool, &channel_id, &user_id, "react to me").await;

    // Add a reaction
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, '👍', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&msg_id)
    .bind(&user_id)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    let res = server
        .get(&format!("/api/messages/reactions?ids={}", msg_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: Vec<serde_json::Value> = res.json();
    assert_eq!(body.len(), 1);
    assert_eq!(body[0]["emoji"], "👍");
    assert_eq!(body[0]["messageId"], msg_id);
}

/// Reactions are read only by members of the server the message was sent in, as the messages
/// themselves are; belonging to another server is not enough.
#[tokio::test]
async fn get_reactions_requires_membership_of_the_messages_server() {
    let (server, pool, user_id, token, _server_id, channel_id) = setup_with_channel().await;
    let msg_id = insert_message(&pool, &channel_id, &user_id, "react to me").await;
    sqlx::query(
        "INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, '👍', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&msg_id)
    .bind(&user_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&pool)
    .await
    .unwrap();

    // Someone in a server of their own, with a message there.
    let (outsider_id, outsider_token) = common::create_test_user(&pool, "outsider").await;
    let other_server = common::create_test_server(&pool, &outsider_id, "Elsewhere").await;
    let other_channel = common::create_text_channel(&pool, &other_server, "theirs").await;
    let own_msg = insert_message(&pool, &other_channel, &outsider_id, "mine").await;

    for ids in [msg_id.clone(), format!("{own_msg},{msg_id}")] {
        let res = server
            .get("/api/messages/reactions")
            .add_query_param("ids", &ids)
            .authorization_bearer(&outsider_token)
            .await;
        res.assert_status(StatusCode::FORBIDDEN);
    }

    // Their own messages, and ids of messages that are gone, still answer.
    let res = server
        .get("/api/messages/reactions")
        .add_query_param("ids", format!("{own_msg},deleted-message"))
        .authorization_bearer(&outsider_token)
        .await;
    res.assert_status_ok();
    assert!(res.json::<Vec<serde_json::Value>>().is_empty());

    // The member still gets them.
    let res = server
        .get("/api/messages/reactions")
        .add_query_param("ids", &msg_id)
        .authorization_bearer(&token)
        .await;
    res.assert_status_ok();
    assert_eq!(res.json::<Vec<serde_json::Value>>().len(), 1);
}
