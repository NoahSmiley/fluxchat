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

    // Pages of 50.
    for i in 0..52 {
        let at = format!("2026-01-01T00:00:{i:02}Z");
        message_at(&pool, &channel_id, &user_id, &format!("msg {i}"), &at).await;
    }
    let body = get(&server, &token, &path).await;
    let newest: Vec<String> = (2..52).map(|i| format!("msg {i}")).collect();
    assert_eq!(contents(&body), newest);
    assert_eq!(body["hasMore"], true);
    // The cursor leads to the older messages, oldest first.
    let older = format!("{path}?cursor={}", body["cursor"].as_str().unwrap());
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

/// A page carries its messages' reactions, so they show together, and only theirs.
#[tokio::test]
async fn a_page_brings_its_messages_reactions() {
    let (server, pool, user_id, token, _, channel_id) = setup().await;
    let mut ids = Vec::new();
    for i in 0..52 {
        let at = format!("2026-01-01T00:00:{i:02}Z");
        ids.push(message_at(&pool, &channel_id, &user_id, &format!("msg {i}"), &at).await);
    }
    for (n, id) in [(1, &ids[0]), (2, &ids[51])] {
        sqlx::query("INSERT INTO reactions (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, '👍', '')")
            .bind(format!("r{n}"))
            .bind(id)
            .bind(&user_id)
            .execute(&pool)
            .await
            .unwrap();
    }

    let path = format!("/api/channels/{channel_id}/messages");
    let newest = get(&server, &token, &path).await;
    let on = |body: &Value| -> Vec<String> {
        body["reactions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["messageId"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(on(&newest), [ids[51].clone()]);

    let older = format!("{path}?cursor={}", newest["cursor"].as_str().unwrap());
    assert_eq!(on(&get(&server, &token, &older).await), [ids[0].clone()]);
}

#[tokio::test]
async fn search_matches_words_with_apostrophes() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    message(&pool, &channel_id, &user_id, "I don't know").await;
    message(&pool, &channel_id, &user_id, "unrelated").await;

    let search = format!("/api/servers/{server_id}/messages/search");
    let path = format!("{search}?q=don't");
    assert_eq!(
        contents(&get(&server, &token, &path).await),
        ["I don't know"]
    );

    // Terms with nothing searchable in them are dropped rather than sent to FTS.
    let path = format!("{search}?q=%27+%21%21&has=link");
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

    let path = format!("/api/servers/{server_id}/messages/search?q=needle");
    assert_eq!(
        contents(&get(&server, &token, &path).await),
        ["needle here"]
    );
}

/// Search looks at what a message says, never at its id, though the index holds both.
#[tokio::test]
async fn search_matches_the_text_not_the_id() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    let id = "deadbeef-0000-4000-8000-000000000a11";
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'nothing to see', ?)",
    )
    .bind(id)
    .bind(&channel_id)
    .bind(&user_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, 'nothing to see')")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    message(&pool, &channel_id, &user_id, "dead air").await;

    for q in ["dead", "deadbeef", "4000"] {
        let path = format!("/api/servers/{server_id}/messages/search?q={q}");
        let found = contents(&get(&server, &token, &path).await).join("|");
        let expected = if q == "dead" { "dead air" } else { "" };
        assert_eq!(found, expected, "q={q}");
    }
}

/// `n` minutes into 2020 (minute 0 is midnight on January 1st).
fn minute(n: usize) -> String {
    let at = chrono::DateTime::parse_from_rfc3339("2020-01-01T00:00:00Z").unwrap()
        + chrono::TimeDelta::minutes(n as i64);
    at.to_rfc3339()
}

/// "needle `n`", sent `n` minutes into 2020.
async fn needle(pool: &SqlitePool, channel_id: &str, sender_id: &str, n: usize) -> String {
    let content = format!("needle {n}");
    message_at(pool, channel_id, sender_id, &content, &minute(n)).await
}

/// A word in hundreds of messages: the newest 50, newest first.
#[tokio::test]
async fn a_common_word_finds_its_newest_messages() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    for n in 0..450 {
        needle(&pool, &channel_id, &user_id, n).await;
    }
    let path = format!("/api/servers/{server_id}/messages/search?q=needle");
    let expected: Vec<String> = (400..450).rev().map(|n| format!("needle {n}")).collect();
    assert_eq!(contents(&get(&server, &token, &path).await), expected);
}

/// Editing indexes a message anew, after messages sent since: hundreds of old messages edited
/// late never hide a newer one from a search.
#[tokio::test]
async fn old_messages_edited_late_never_hide_a_newer_one() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    let mut old = Vec::new();
    for n in 0..420 {
        old.push(needle(&pool, &channel_id, &user_id, n).await);
    }
    let later = "2026-01-01T00:00:00+00:00";
    message_at(&pool, &channel_id, &user_id, "needle new", later).await;
    // Each edited as ws::handler::chat edits: unindexed, indexed again, marked edited.
    for (n, id) in old.iter().enumerate() {
        let content = format!("needle {n} (edited)");
        sqlx::query("UPDATE messages SET content = ?, edited_at = ? WHERE id = ?")
            .bind(&content)
            .bind("2026-02-01T00:00:00+00:00")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM messages_fts WHERE message_id = ?")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
            .bind(id)
            .bind(&content)
            .execute(&pool)
            .await
            .unwrap();
    }

    let path = format!("/api/servers/{server_id}/messages/search?q=needle");
    let body = get(&server, &token, &path).await;
    let found = contents(&body);
    assert_eq!(found.len(), 50);
    assert_eq!(found[0], "needle new");
    assert_eq!(found[1], "needle 419 (edited)");
    assert_eq!(found[49], "needle 371 (edited)");
}

/// A mention is `@name` anywhere in the text, in any case, even glued to more of it.
#[tokio::test]
async fn mentions_are_found_however_they_are_written() {
    let (server, pool, user_id, token, server_id, channel_id) = setup().await;
    let says = [
        "hi @Rob_003!",
        "mail rob@rob_003.example",
        "@rob_003x is someone else",
        "@rob_003_2 too",
        "rob_003 without the at",
        "@rob 003 apart",
        "@robert",
    ];
    for (n, content) in says.iter().enumerate() {
        message_at(&pool, &channel_id, &user_id, content, &minute(n)).await;
    }
    let found = |username: &'static str| {
        let server = &server;
        let token = &token;
        let server_id = &server_id;
        async move {
            let res = server
                .get(&format!("/api/servers/{server_id}/messages/search"))
                .add_query_param("mentions_username", username)
                .authorization_bearer(token)
                .await;
            let body: Value = res.json();
            let found: Vec<String> = contents(&body).iter().map(|c| c.to_string()).collect();
            found
        }
    };
    assert_eq!(
        found("rob_003").await,
        [
            "@rob_003_2 too",
            "@rob_003x is someone else",
            "mail rob@rob_003.example",
            "hi @Rob_003!"
        ]
    );
    assert_eq!(
        found("rob").await,
        [
            "@robert",
            "@rob 003 apart",
            "@rob_003_2 too",
            "@rob_003x is someone else",
            "mail rob@rob_003.example",
            "hi @Rob_003!"
        ]
    );
    assert_eq!(found("ROBERT").await, ["@robert"]);
    // With words to look for as well, both must be there.
    let res = server
        .get(&format!("/api/servers/{server_id}/messages/search"))
        .add_query_param("q", "someone")
        .add_query_param("mentions_username", "rob_003")
        .authorization_bearer(&token)
        .await;
    assert_eq!(contents(&res.json()), ["@rob_003x is someone else"]);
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
