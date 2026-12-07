//! Threads (crate::threads): starting one from a channel message and what is refused, listing,
//! messages and reactions in a thread and who hears of them, its count, following, the archive
//! sweep and reopening, renaming and deleting, and what deleting the parent channel takes along.

mod common;

use std::sync::Arc;

use common::ws_helpers::{drain_messages, send_json, ws_connect, WsStream};
use flux_server::{config::Config, AppState};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// noah's server (he owns it) with tim and maya as members, a text channel and a voice channel.
struct World {
    base: String,
    pool: SqlitePool,
    state: Arc<AppState>,
    http: reqwest::Client,
    server_id: String,
    general: String,
    voice: String,
    noah: (String, String),
    tim: (String, String),
    maya: (String, String),
}

async fn world() -> World {
    world_with(common::test_config()).await
}

async fn world_with(config: Config) -> World {
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), config);
    let app = flux_server::routes::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let noah = common::create_test_user(&pool, "noah").await;
    let tim = common::create_test_user(&pool, "tim").await;
    let maya = common::create_test_user(&pool, "maya").await;
    let server_id = common::create_test_server(&pool, &noah.0, "flux").await;
    common::add_member(&pool, &tim.0, &server_id, "member").await;
    common::add_member(&pool, &maya.0, &server_id, "member").await;
    let general = common::create_text_channel(&pool, &server_id, "general").await;
    let voice = common::create_voice_channel(&pool, &server_id, "lounge").await;
    World {
        base,
        pool,
        state,
        http: reqwest::Client::new(),
        server_id,
        general,
        voice,
        noah,
        tim,
        maya,
    }
}

impl World {
    async fn send(
        &self,
        method: reqwest::Method,
        token: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut request = self
            .http
            .request(method, format!("{}/api{path}", self.base))
            .bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status().as_u16();
        let text = response.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn status(
        &self,
        method: reqwest::Method,
        token: &str,
        path: &str,
        body: Option<Value>,
    ) -> u16 {
        self.send(method, token, path, body).await.0
    }

    async fn post_thread(&self, token: &str, channel: &str, body: Value) -> u16 {
        let path = format!("/channels/{channel}/threads");
        self.status(reqwest::Method::POST, token, &path, Some(body))
            .await
    }

    async fn get(&self, token: &str, path: &str) -> Value {
        let (status, body) = self.send(reqwest::Method::GET, token, path, None).await;
        assert_eq!(status, 200, "GET {path}: {body}");
        body
    }

    /// A message in `channel`, stored and indexed as sent ones are.
    async fn message(&self, channel: &str, sender: &str, content: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(channel)
        .bind(sender)
        .bind(content)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
            .bind(&id)
            .bind(content)
            .execute(&self.pool)
            .await
            .unwrap();
        id
    }

    /// Starts a thread from `message_id` as the holder of `token`; it must work.
    async fn start(&self, token: &str, message_id: &str, name: Option<&str>) -> Value {
        let path = format!("/channels/{}/threads", self.general);
        let (status, body) = self
            .send(
                reqwest::Method::POST,
                token,
                &path,
                Some(json!({ "messageId": message_id, "name": name })),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        body
    }

    /// A gateway connection subscribed to `channels`, with what it heard on the way drained.
    async fn watch(&self, token: &str, channels: &[&str]) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        for channel in channels {
            send_json(
                &mut ws,
                &json!({ "type": "join_channel", "channelId": channel }),
            )
            .await;
        }
        drain_messages(&mut ws).await;
        ws
    }

    async fn scalar(&self, sql: &str, bind: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(bind)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["type"] == kind).collect()
}

async fn say(ws: &mut WsStream, channel: &str, content: &str) {
    send_json(
        ws,
        &json!({ "type": "send_message", "channelId": channel, "content": content }),
    )
    .await;
}

#[tokio::test]
async fn a_thread_is_a_channel_of_its_own_under_its_text_channel() {
    let w = world().await;
    let starter = w
        .message(&w.general, &w.tim.0, "anyone up for friday?")
        .await;

    let thread = w
        .start(&w.noah.1, &starter, Some("  plans\nfor   friday "))
        .await;
    let id = thread["id"].as_str().unwrap();
    assert_eq!(thread["name"], "plans for friday");
    assert_eq!(thread["parentChannelId"], w.general.as_str());
    assert_eq!(thread["serverId"], w.server_id.as_str());
    assert_eq!(thread["starterMessageId"], starter.as_str());
    assert_eq!(thread["creatorId"], w.noah.0.as_str());
    assert_eq!(thread["messageCount"], 0);
    assert_eq!(thread["archived"], false);
    assert_eq!(thread["following"], true);
    let (kind, parent): (String, String) =
        sqlx::query_as("SELECT type, parent_id FROM channels WHERE id = ?")
            .bind(id)
            .fetch_one(&w.pool)
            .await
            .unwrap();
    assert_eq!(
        (kind.as_str(), parent.as_str()),
        ("thread", w.general.as_str())
    );

    // Older apps would show it as a channel: the channel list leaves it out.
    let channels = w
        .get(&w.tim.1, &format!("/servers/{}/channels", w.server_id))
        .await;
    let ids: Vec<&str> = channels
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert!(!ids.contains(&id) && ids.contains(&w.general.as_str()));

    // Without a name, the start of the message names it (past a reply's quote).
    let reply = w
        .message(
            &w.general,
            &w.maya.0,
            "> @tim: anyone up for friday?\nme, after 8",
        )
        .await;
    assert_eq!(
        w.start(&w.maya.1, &reply, None).await["name"],
        "me, after 8"
    );
}

#[tokio::test]
async fn a_thread_is_refused_twice_from_one_message_from_a_thread_and_from_outside() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "hello").await;
    let thread = w.start(&w.tim.1, &starter, Some("one")).await;
    let thread_id = thread["id"].as_str().unwrap();

    // One thread per message.
    assert_eq!(
        w.post_thread(
            &w.maya.1,
            &w.general,
            json!({ "messageId": starter, "name": "two" })
        )
        .await,
        409
    );
    // Not from a message in a thread.
    let inside = w.message(thread_id, &w.maya.0, "in the thread").await;
    assert_eq!(
        w.post_thread(&w.maya.1, thread_id, json!({ "messageId": inside }))
            .await,
        400
    );
    // Not from a voice channel, nor with a message that isn't in the channel named.
    let other = w.message(&w.voice, &w.maya.0, "odd").await;
    assert_eq!(
        w.post_thread(&w.maya.1, &w.voice, json!({ "messageId": other }))
            .await,
        400
    );
    assert_eq!(
        w.post_thread(&w.maya.1, &w.general, json!({ "messageId": other }))
            .await,
        404
    );
    // Not from another server.
    let stranger = common::create_test_user(&w.pool, "stranger").await;
    let fresh = w.message(&w.general, &w.tim.0, "fresh").await;
    assert_eq!(
        w.post_thread(&stranger.1, &w.general, json!({ "messageId": fresh }))
            .await,
        403
    );
    // Names up to 100 characters.
    let long = json!({ "messageId": fresh, "name": "x".repeat(101) });
    assert_eq!(w.post_thread(&w.maya.1, &w.general, long).await, 400);
    // A DM isn't a channel.
    assert_eq!(
        w.post_thread(&w.maya.1, "no-such-channel", json!({ "messageId": fresh }))
            .await,
        404
    );

    let threads = w
        .scalar(
            "SELECT COUNT(*) FROM threads WHERE parent_channel_id = ?",
            &w.general,
        )
        .await;
    assert_eq!(threads, 1);
}

#[tokio::test]
async fn messages_reactions_and_typing_in_a_thread_reach_its_subscribers() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "stream stutter").await;
    // tim watches only the channel: starting the thread subscribes him to it, before his own join.
    let mut tim = w.watch(&w.tim.1, &[&w.general]).await;
    let thread = w.start(&w.noah.1, &starter, Some("stutter")).await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let created = drain_messages(&mut tim).await;
    assert_eq!(
        of_type(&created, "thread_created")[0]["thread"]["id"],
        thread_id.as_str()
    );
    assert!(created
        .iter()
        .all(|e| e.get("thread").and_then(|t| t.get("following")).is_none()));

    let mut noah = w.watch(&w.noah.1, &[&w.general, &thread_id]).await;
    say(&mut noah, &thread_id, "both tiles decode on their own now").await;
    let heard = drain_messages(&mut tim).await;
    let message = of_type(&heard, "message")[0]["message"].clone();
    assert_eq!(message["channelId"], thread_id.as_str());
    drain_messages(&mut noah).await;

    let message_id = message["id"].as_str().unwrap();
    send_json(
        &mut tim,
        &json!({ "type": "add_reaction", "messageId": message_id, "emoji": "👍" }),
    )
    .await;
    send_json(
        &mut tim,
        &json!({ "type": "typing_start", "channelId": thread_id }),
    )
    .await;
    let heard = drain_messages(&mut noah).await;
    assert_eq!(of_type(&heard, "reaction_add")[0]["messageId"], message_id);
    assert_eq!(
        of_type(&heard, "typing")[0]["channelId"],
        thread_id.as_str()
    );

    // The thread's history is its own, and search finds what was said in it.
    let page = w
        .get(&w.maya.1, &format!("/channels/{thread_id}/messages"))
        .await;
    assert_eq!(
        page["items"][0]["content"],
        "both tiles decode on their own now"
    );
    assert_eq!(page["reactions"][0]["emoji"], "👍");
    let found = w
        .get(
            &w.maya.1,
            &format!("/servers/{}/messages/search?q=tiles", w.server_id),
        )
        .await;
    assert_eq!(found["items"][0]["channelId"], thread_id.as_str());
}

#[tokio::test]
async fn a_message_counts_in_its_thread_and_its_sender_follows() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "plans").await;
    let thread = w.start(&w.tim.1, &starter, Some("plans")).await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    // noah watches the channel only: the starter message's line is what he sees change.
    let mut noah = w.watch(&w.noah.1, &[&w.general]).await;
    let mut maya = w.watch(&w.maya.1, &[&thread_id]).await;
    drain_messages(&mut noah).await;
    let threads = format!("/servers/{}/threads", w.server_id);
    assert_eq!(
        w.get(&w.maya.1, &threads).await["items"][0]["following"],
        false
    );

    say(&mut maya, &thread_id, "I'm in").await;
    let sent = drain_messages(&mut maya).await;
    let message = of_type(&sent, "message")[0]["message"].clone();
    let update = drain_messages(&mut noah).await;
    let update = of_type(&update, "thread_update")[0]["thread"].clone();
    assert_eq!(update["messageCount"], 1);
    assert_eq!(update["lastMessageAt"], message["createdAt"]);
    let mine = w.get(&w.maya.1, &threads).await["items"][0].clone();
    assert_eq!(
        (mine["messageCount"].clone(), mine["following"].clone()),
        (json!(1), json!(true))
    );

    // Deleting it counts it out again.
    send_json(
        &mut maya,
        &json!({ "type": "delete_message", "messageId": message["id"] }),
    )
    .await;
    let update = drain_messages(&mut noah).await;
    assert_eq!(
        of_type(&update, "thread_update")[0]["thread"]["messageCount"],
        0
    );
}

#[tokio::test]
async fn a_thread_names_the_last_three_people_who_wrote_in_it() {
    let w = world().await;
    let sam = common::create_test_user(&w.pool, "sam").await;
    common::add_member(&w.pool, &sam.0, &w.server_id, "member").await;
    let starter = w.message(&w.general, &w.tim.0, "plans").await;
    let thread = w.start(&w.tim.1, &starter, Some("plans")).await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    assert_eq!(thread["recentSenderIds"], json!([]));

    // Each person once, by their latest message, the newest first.
    for (sender, content) in [
        (&w.tim.0, "a"),
        (&w.maya.0, "b"),
        (&w.tim.0, "c"),
        (&w.noah.0, "d"),
    ] {
        w.message(&thread_id, sender, content).await;
    }
    let read = w.get(&w.maya.1, &format!("/threads/{thread_id}")).await;
    assert_eq!(
        read["recentSenderIds"],
        json!([w.noah.0, w.tim.0, w.maya.0])
    );

    // A new one: three at most, in the update the starter's line takes, the list and history.
    let mut noah = w.watch(&w.noah.1, &[&w.general]).await;
    let mut sam_ws = w.watch(&sam.1, &[&thread_id]).await;
    say(&mut sam_ws, &thread_id, "e").await;
    let sent = drain_messages(&mut sam_ws).await;
    let message = of_type(&sent, "message")[0]["message"].clone();
    let update = drain_messages(&mut noah).await;
    let now = json!([sam.0, w.noah.0, w.tim.0]);
    assert_eq!(
        of_type(&update, "thread_update")[0]["thread"]["recentSenderIds"],
        now
    );
    let listed = w
        .get(&w.maya.1, &format!("/servers/{}/threads", w.server_id))
        .await;
    assert_eq!(listed["items"][0]["recentSenderIds"], now);
    let page = w
        .get(&w.noah.1, &format!("/channels/{}/messages", w.general))
        .await;
    let line = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == starter.as_str())
        .unwrap()["thread"]
        .clone();
    assert_eq!(line["recentSenderIds"], now);

    // Deleting it gives the place back.
    send_json(
        &mut sam_ws,
        &json!({ "type": "delete_message", "messageId": message["id"] }),
    )
    .await;
    let update = drain_messages(&mut noah).await;
    assert_eq!(
        of_type(&update, "thread_update")[0]["thread"]["recentSenderIds"],
        json!([w.noah.0, w.tim.0, w.maya.0])
    );
}

#[tokio::test]
async fn history_pages_show_each_thread_under_the_message_it_started_from() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "first").await;
    let other = w.message(&w.general, &w.tim.0, "second").await;
    let thread = w.start(&w.maya.1, &starter, Some("about the first")).await;

    let page = w
        .get(&w.noah.1, &format!("/channels/{}/messages", w.general))
        .await;
    let items = page["items"].as_array().unwrap();
    let of = |id: &str| items.iter().find(|m| m["id"] == id).unwrap().clone();
    assert_eq!(of(&starter)["thread"]["id"], thread["id"]);
    assert_eq!(of(&starter)["thread"]["name"], "about the first");
    assert_eq!(of(&starter)["thread"]["messageCount"], 0);
    assert!(of(&other).get("thread").is_none());
}

#[tokio::test]
async fn following_and_unfollowing() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "hi").await;
    let thread = w.start(&w.tim.1, &starter, None).await;
    let read = format!("/threads/{}", thread["id"].as_str().unwrap());
    let path = format!("{read}/follow");

    assert_eq!(w.get(&w.maya.1, &read).await["following"], false);
    assert_eq!(
        w.status(reqwest::Method::PUT, &w.maya.1, &path, None).await,
        204
    );
    assert_eq!(w.get(&w.maya.1, &read).await["following"], true);
    assert_eq!(
        w.status(reqwest::Method::DELETE, &w.maya.1, &path, None)
            .await,
        204
    );
    assert_eq!(w.get(&w.maya.1, &read).await["following"], false);
    let stranger = common::create_test_user(&w.pool, "stranger").await;
    assert_eq!(
        w.status(reqwest::Method::PUT, &stranger.1, &path, None)
            .await,
        403
    );
}

#[tokio::test]
async fn quiet_threads_are_archived_and_a_message_reopens_one() {
    let w = world_with(Config {
        thread_archive_after_secs: 3600,
        ..common::test_config()
    })
    .await;
    let quiet = w
        .start(
            &w.tim.1,
            &w.message(&w.general, &w.tim.0, "old news").await,
            Some("quiet"),
        )
        .await;
    let busy = w
        .start(
            &w.tim.1,
            &w.message(&w.general, &w.tim.0, "new news").await,
            Some("busy"),
        )
        .await;
    let quiet_id = quiet["id"].as_str().unwrap().to_string();
    sqlx::query(
        "UPDATE threads SET message_count = 1, last_message_at = ? WHERE channel_id = ?",
    )
    .bind((chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339())
    .bind(&quiet_id)
    .execute(&w.pool)
    .await
    .unwrap();
    // maya came after the threads did: she watches the channel, not them.
    let mut maya = w.watch(&w.maya.1, &[&w.general]).await;

    let done = flux_server::threads::clean_up(&w.state).await.unwrap();
    assert_eq!(
        done.archived
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        [quiet_id.as_str()]
    );
    assert!(done.deleted.is_empty());
    // Following it ended with it: no unread marks from an old thread.
    let thread_path = format!("/threads/{quiet_id}");
    assert_eq!(w.get(&w.tim.1, &thread_path).await["following"], false);
    assert_eq!(
        w.get(&w.tim.1, &format!("/threads/{}", busy["id"].as_str().unwrap()))
            .await["following"],
        true
    );
    let heard = drain_messages(&mut maya).await;
    let update = &of_type(&heard, "thread_update")[0]["thread"];
    assert_eq!(
        (update["id"].as_str(), update["archived"].clone()),
        (Some(quiet_id.as_str()), json!(true))
    );
    let threads = format!("/servers/{}/threads", w.server_id);
    let active = w.get(&w.maya.1, &threads).await;
    assert_eq!(active["items"].as_array().unwrap().len(), 1);
    assert_eq!(active["items"][0]["id"], busy["id"]);
    let old = w
        .get(
            &w.maya.1,
            &format!("{threads}?archived=true&channel_id={}", w.general),
        )
        .await;
    assert_eq!(old["items"][0]["id"], quiet_id.as_str());
    assert_eq!(old["hasMore"], false);

    // A message reopens it; maya hears that first, then the message itself.
    let mut tim = w.watch(&w.tim.1, &[]).await;
    drain_messages(&mut maya).await;
    say(&mut tim, &quiet_id, "not so quiet").await;
    let heard = drain_messages(&mut maya).await;
    let kinds: Vec<&str> = heard.iter().filter_map(|e| e["type"].as_str()).collect();
    assert_eq!(kinds, ["thread_update", "message"]);
    assert_eq!(heard[0]["thread"]["archived"], false);
    assert_eq!(heard[0]["thread"]["messageCount"], 2);
    assert_eq!(
        w.get(&w.maya.1, &threads).await["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // Posting in it again follows it again, for the one who posted.
    assert_eq!(w.get(&w.tim.1, &thread_path).await["following"], true);
    assert_eq!(w.get(&w.maya.1, &thread_path).await["following"], false);
}

/// A thread in `w.general` with `messages` counted and its last one `minutes_ago`.
async fn aged_thread(w: &World, name: &str, messages: i64, minutes_ago: i64) -> String {
    let starter = w.message(&w.general, &w.tim.0, name).await;
    let id = w.start(&w.tim.1, &starter, Some(name)).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    sqlx::query(
        "UPDATE threads SET message_count = ?, last_message_at = ? WHERE channel_id = ?",
    )
    .bind(messages)
    .bind((chrono::Utc::now() - chrono::Duration::minutes(minutes_ago)).to_rfc3339())
    .bind(&id)
    .execute(&w.pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn old_threads_are_cleaned_up_by_how_alive_they_were() {
    // An hour's archive time: quiet threads go after 20 minutes, busy ones after 140.
    let w = world_with(Config {
        thread_archive_after_secs: 3600,
        ..common::test_config()
    })
    .await;
    let quiet = aged_thread(&w, "quiet", 2, 30).await;
    let quiet_young = aged_thread(&w, "quiet young", 1, 10).await;
    let normal = aged_thread(&w, "normal", 3, 70).await;
    let normal_young = aged_thread(&w, "normal young", 19, 30).await;
    let busy = aged_thread(&w, "busy", 25, 150).await;
    let busy_young = aged_thread(&w, "busy young", 20, 70).await;
    let empty = aged_thread(&w, "empty", 0, 30).await;
    let empty_young = aged_thread(&w, "empty young", 0, 10).await;
    // A count gone wrong never deletes what someone wrote: a thread holding a message stays.
    let written = aged_thread(&w, "written", 0, 30).await;
    w.message(&written, &w.maya.0, "still here").await;
    let empty_starter: String =
        sqlx::query_scalar("SELECT starter_message_id FROM threads WHERE channel_id = ?")
            .bind(&empty)
            .fetch_one(&w.pool)
            .await
            .unwrap();
    let mut maya = w.watch(&w.maya.1, &[]).await;

    let done = flux_server::threads::clean_up(&w.state).await.unwrap();
    let mut archived: Vec<&str> = done.archived.iter().map(|t| t.id.as_str()).collect();
    archived.sort();
    let mut expected = vec![quiet.as_str(), normal.as_str(), busy.as_str()];
    expected.sort();
    assert_eq!(archived, expected);
    assert_eq!(done.deleted, std::slice::from_ref(&empty));

    // The others stay as they were.
    for id in [&quiet_young, &normal_young, &busy_young, &empty_young, &written] {
        let archived_at: Option<String> =
            sqlx::query_scalar("SELECT archived_at FROM threads WHERE channel_id = ?")
                .bind(id)
                .fetch_one(&w.pool)
                .await
                .unwrap();
        assert!(archived_at.is_none(), "{id} stays active");
    }
    // Deleting an empty one leaves the message it started from, and the members hear of it.
    let starter_left: i64 = w
        .scalar("SELECT COUNT(*) FROM messages WHERE id = ?", &empty_starter)
        .await;
    assert_eq!(starter_left, 1);
    let heard = drain_messages(&mut maya).await;
    let gone = of_type(&heard, "thread_deleted");
    assert_eq!(gone.len(), 1);
    assert_eq!(
        (gone[0]["threadId"].as_str(), gone[0]["starterMessageId"].as_str()),
        (Some(empty.as_str()), Some(empty_starter.as_str()))
    );
    assert_eq!(of_type(&heard, "thread_update").len(), 3);
    assert_eq!(
        w.status(reqwest::Method::GET, &w.maya.1, &format!("/threads/{empty}"), None)
            .await,
        404
    );
}

#[tokio::test]
async fn admins_turn_cleaning_up_off_and_on_and_it_is_recorded() {
    let w = world_with(Config {
        thread_archive_after_secs: 3600,
        ..common::test_config()
    })
    .await;
    let quiet = aged_thread(&w, "quiet", 1, 30).await;
    let empty = aged_thread(&w, "empty", 0, 30).await;
    let server = format!("/servers/{}", w.server_id);
    let off = json!({ "threadCleanup": false });

    // Members can't; the owner and admins can, and everyone hears it.
    assert_eq!(
        w.status(reqwest::Method::PATCH, &w.maya.1, &server, Some(off.clone()))
            .await,
        403
    );
    let mut maya = w.watch(&w.maya.1, &[]).await;
    let (status, answer) = w
        .send(reqwest::Method::PATCH, &w.noah.1, &server, Some(off))
        .await;
    assert_eq!((status, answer["threadCleanup"].clone()), (200, json!(false)));
    let heard = drain_messages(&mut maya).await;
    assert_eq!(
        of_type(&heard, "server_updated")[0]["threadCleanup"],
        false
    );
    let listed = w.get(&w.maya.1, "/servers").await;
    assert_eq!(listed[0]["threadCleanup"], false);

    // Off: nothing is archived or deleted.
    let done = flux_server::threads::clean_up(&w.state).await.unwrap();
    assert!(done.archived.is_empty() && done.deleted.is_empty());

    // On again: the next cleanup does both.
    let on = json!({ "threadCleanup": true });
    w.send(reqwest::Method::PATCH, &w.noah.1, &server, Some(on))
        .await;
    let done = flux_server::threads::clean_up(&w.state).await.unwrap();
    assert_eq!(done.archived[0].id, quiet);
    assert_eq!(done.deleted, [empty]);

    // Both changes are in the audit log, newest first.
    let log = w.get(&w.noah.1, &format!("{server}/audit-log")).await;
    let entries: Vec<&Value> = log["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["action"] == "server_update")
        .collect();
    assert_eq!(
        entries
            .iter()
            .map(|e| e["details"]["threadCleanup"].clone())
            .collect::<Vec<_>>(),
        [
            json!({ "from": false, "to": true }),
            json!({ "from": true, "to": false })
        ]
    );
}

#[tokio::test]
async fn archived_threads_are_found_by_name() {
    let w = world().await;
    for name in ["ranked tonight", "Ranked scrims", "keyboards 50%_off", "keyboards 50 off"] {
        let starter = w.message(&w.general, &w.tim.0, name).await;
        w.start(&w.tim.1, &starter, Some(name)).await;
    }
    sqlx::query("UPDATE threads SET archived_at = ?")
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&w.pool)
        .await
        .unwrap();
    let find = |q: &str| {
        format!(
            "/servers/{}/threads?archived=true&channel_id={}&q={}",
            w.server_id,
            w.general,
            urlencoding(q)
        )
    };
    let names = |page: &Value| -> Vec<String> {
        let mut names: Vec<String> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect();
        names.sort();
        names
    };

    // Any case; its own % and _ are only themselves; a blank search is none.
    assert_eq!(
        names(&w.get(&w.maya.1, &find("RANKED")).await),
        ["Ranked scrims", "ranked tonight"]
    );
    assert_eq!(
        names(&w.get(&w.maya.1, &find("50%_")).await),
        ["keyboards 50%_off"]
    );
    assert_eq!(names(&w.get(&w.maya.1, &find("  ")).await).len(), 4);
    assert!(names(&w.get(&w.maya.1, &find("nothing like it")).await).is_empty());
}

/// `text` as a query string value.
fn urlencoding(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'~' => (b as char).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

#[tokio::test]
async fn the_server_archives_on_its_own_after_the_time_it_is_given() {
    let w = world_with(Config {
        thread_archive_after_secs: 1,
        ..common::test_config()
    })
    .await;
    // A one-second archive time: a quiet thread goes after a third of it, an empty one is deleted.
    let thread = aged_thread(&w, "brief", 1, 0).await;
    let empty = aged_thread(&w, "nothing", 0, 0).await;
    let mut maya = w.watch(&w.maya.1, &[]).await;
    let started = std::time::Instant::now();
    flux_server::threads::spawn_archiver(w.state.clone());

    let (mut archived, mut deleted) = (false, false);
    for _ in 0..30 {
        let heard = drain_messages(&mut maya).await;
        archived |= heard.iter().any(|e| {
            e["type"] == "thread_update"
                && e["thread"]["id"] == thread.as_str()
                && e["thread"]["archived"] == true
        });
        deleted |= heard
            .iter()
            .any(|e| e["type"] == "thread_deleted" && e["threadId"] == empty.as_str());
        if archived && deleted {
            break;
        }
    }
    assert!(archived && deleted);
    // Within a sweep or two of their time (it looks every second).
    assert!(started.elapsed() < std::time::Duration::from_secs(4));
}

#[tokio::test]
async fn its_creator_and_admins_rename_a_thread_and_admins_delete_one() {
    let w = world().await;
    let starter = w.message(&w.general, &w.tim.0, "rename me").await;
    let thread = w.start(&w.tim.1, &starter, Some("first name")).await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let path = format!("/threads/{thread_id}");
    let mut maya = w.watch(&w.maya.1, &[]).await;
    let patch = reqwest::Method::PATCH;
    let named = |name: &str| Some(json!({ "name": name }));

    assert_eq!(
        w.status(patch.clone(), &w.maya.1, &path, named("mine now"))
            .await,
        403
    );
    assert_eq!(
        w.status(patch.clone(), &w.tim.1, &path, named("  ")).await,
        400
    );
    assert_eq!(
        w.status(patch.clone(), &w.tim.1, &path, named(&"x".repeat(101)))
            .await,
        400
    );
    assert_eq!(
        w.status(patch.clone(), &w.tim.1, &path, named("second name"))
            .await,
        200
    );
    assert_eq!(
        w.status(patch, &w.noah.1, &path, named("third name")).await,
        200
    );
    let heard = drain_messages(&mut maya).await;
    let names: Vec<&str> = of_type(&heard, "thread_update")
        .iter()
        .filter_map(|e| e["thread"]["name"].as_str())
        .collect();
    assert_eq!(names, ["second name", "third name"]);

    // Only admins delete, and the thread's messages and their search rows go with it.
    let mut tim = w.watch(&w.tim.1, &[&thread_id]).await;
    say(&mut tim, &thread_id, "findable words").await;
    drain_messages(&mut tim).await;
    assert_eq!(
        w.send(reqwest::Method::DELETE, &w.tim.1, &path, None)
            .await
            .0,
        403
    );
    assert_eq!(
        w.send(reqwest::Method::DELETE, &w.noah.1, &path, None)
            .await
            .0,
        204
    );
    let heard = drain_messages(&mut maya).await;
    let deleted = of_type(&heard, "thread_deleted")[0];
    assert_eq!(deleted["threadId"], thread_id.as_str());
    assert_eq!(deleted["parentChannelId"], w.general.as_str());
    assert_eq!(deleted["starterMessageId"], starter.as_str());
    assert_eq!(
        w.scalar("SELECT COUNT(*) FROM channels WHERE id = ?", &thread_id)
            .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM messages WHERE channel_id = ?",
            &thread_id
        )
        .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM thread_members WHERE thread_id = ?",
            &thread_id
        )
        .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?",
            "findable"
        )
        .await,
        0
    );
    assert_eq!(
        w.send(reqwest::Method::GET, &w.noah.1, &path, None).await.0,
        404
    );
    // The message it started from stays.
    assert_eq!(
        w.scalar("SELECT COUNT(*) FROM messages WHERE id = ?", &starter)
            .await,
        1
    );
}

#[tokio::test]
async fn deleting_the_parent_channel_takes_its_threads_with_their_messages() {
    let w = world().await;
    let thread = w
        .start(
            &w.tim.1,
            &w.message(&w.general, &w.tim.0, "doomed").await,
            None,
        )
        .await;
    let thread_id = thread["id"].as_str().unwrap().to_string();
    let mut tim = w.watch(&w.tim.1, &[&thread_id]).await;
    say(&mut tim, &thread_id, "vanishing words").await;
    drain_messages(&mut tim).await;

    let path = format!("/servers/{}/channels/{}", w.server_id, w.general);
    assert_eq!(
        w.send(reqwest::Method::DELETE, &w.noah.1, &path, None)
            .await
            .0,
        204
    );
    assert_eq!(
        w.scalar("SELECT COUNT(*) FROM channels WHERE id = ?", &thread_id)
            .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM threads WHERE channel_id = ?",
            &thread_id
        )
        .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM messages WHERE channel_id = ?",
            &thread_id
        )
        .await,
        0
    );
    assert_eq!(
        w.scalar(
            "SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?",
            "vanishing"
        )
        .await,
        0
    );
}

#[tokio::test]
async fn the_channel_routes_leave_threads_alone() {
    let w = world().await;
    let thread = w
        .start(
            &w.tim.1,
            &w.message(&w.general, &w.tim.0, "mine").await,
            None,
        )
        .await;
    let thread_id = thread["id"].as_str().unwrap();
    let path = format!("/servers/{}/channels/{thread_id}", w.server_id);

    let renamed = w
        .send(
            reqwest::Method::PATCH,
            &w.noah.1,
            &path,
            Some(json!({ "name": "renamed" })),
        )
        .await;
    assert_eq!(renamed.0, 404);
    assert_eq!(
        w.send(reqwest::Method::DELETE, &w.noah.1, &path, None)
            .await
            .0,
        404
    );
    let reorder = format!("/servers/{}/channels/reorder", w.server_id);
    let items = json!({ "items": [{ "id": thread_id, "parentId": null, "position": 0 }] });
    assert_eq!(
        w.send(reqwest::Method::PUT, &w.noah.1, &reorder, Some(items))
            .await
            .0,
        400
    );
    assert_eq!(
        w.scalar("SELECT COUNT(*) FROM channels WHERE id = ?", thread_id)
            .await,
        1
    );
}

#[tokio::test]
async fn a_thread_brings_its_starter_until_that_message_is_deleted() {
    let w = world().await;
    let mut tim = w.watch(&w.tim.1, &[&w.general]).await;
    say(&mut tim, &w.general, "where it began").await;
    let sent = drain_messages(&mut tim).await;
    let starter = of_type(&sent, "message")[0]["message"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let thread = w.start(&w.maya.1, &starter, None).await;
    let path = format!("/threads/{}", thread["id"].as_str().unwrap());
    drain_messages(&mut tim).await;

    let read = w.get(&w.noah.1, &path).await;
    assert_eq!(read["starterMessage"]["content"], "where it began");
    assert_eq!(read["following"], false);

    send_json(
        &mut tim,
        &json!({ "type": "delete_message", "messageId": starter }),
    )
    .await;
    let heard = drain_messages(&mut tim).await;
    let update = &of_type(&heard, "thread_update")[0]["thread"];
    assert_eq!(update["starterMessageId"], Value::Null);
    let read = w.get(&w.noah.1, &path).await;
    assert_eq!(
        (
            read["starterMessageId"].clone(),
            read["starterMessage"].clone()
        ),
        (Value::Null, Value::Null)
    );
}
