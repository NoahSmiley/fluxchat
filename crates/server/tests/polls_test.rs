//! Polls (crate::polls) over the gateway and in history: posting one, voting, who sees the results
//! when, ending one early or on time, and the timers set again at startup.

mod common;

use common::ws_helpers::{drain_messages, send_json, ws_connect, WsStream};
use flux_server::AppState;
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message as WsMessage;

/// alice's server with a text channel: bob and carol are members, erin is an admin, and dave
/// belongs to another server.
struct Setup {
    base: String,
    pool: SqlitePool,
    state: Arc<AppState>,
    channel: String,
    alice: (String, String),
    bob: (String, String),
    carol: (String, String),
    erin: (String, String),
    dave: (String, String),
}

async fn setup() -> Setup {
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), common::test_config());
    let app = flux_server::routes::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let alice = common::create_test_user(&pool, "alice").await;
    let bob = common::create_test_user(&pool, "bob").await;
    let carol = common::create_test_user(&pool, "carol").await;
    let erin = common::create_test_user(&pool, "erin").await;
    let dave = common::create_test_user(&pool, "dave").await;
    let server_id = common::create_test_server(&pool, &alice.0, "Friends").await;
    common::add_member(&pool, &bob.0, &server_id, "member").await;
    common::add_member(&pool, &carol.0, &server_id, "member").await;
    common::add_member(&pool, &erin.0, &server_id, "admin").await;
    common::create_test_server(&pool, &dave.0, "Elsewhere").await;
    let channel = common::create_text_channel(&pool, &server_id, "plans").await;
    Setup {
        base,
        pool,
        state,
        channel,
        alice,
        bob,
        carol,
        erin,
        dave,
    }
}

fn poll(answers: &[&str], multi: bool) -> Value {
    json!({ "question": "Movie night?", "answers": answers, "multi": multi, "durationHours": 4 })
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["type"] == kind).collect()
}

/// The `results` of a poll_results event or a poll: each answer's count.
fn counts(results: &Value) -> Vec<u64> {
    results
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["count"].as_u64().unwrap())
        .collect()
}

/// The next event of `kind`, waiting up to `secs` seconds.
async fn wait_for(ws: &mut WsStream, kind: &str, secs: u64) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        let next = tokio::time::timeout_at(deadline, ws.next()).await.ok()??;
        if let Ok(WsMessage::Text(text)) = next {
            let event: Value = serde_json::from_str(&text).ok()?;
            if event["type"] == kind {
                return Some(event);
            }
        }
    }
}

impl Setup {
    /// A connection that has joined the channel.
    async fn join(&self, user: &(String, String)) -> WsStream {
        let mut ws = ws_connect(&self.base, &user.1).await;
        send_json(
            &mut ws,
            &json!({"type": "join_channel", "channelId": self.channel}),
        )
        .await;
        drain_messages(&mut ws).await;
        ws
    }

    /// Posts `poll` into the channel from `ws` and returns the message event everyone gets.
    async fn post(&self, ws: &mut WsStream, poll: Value) -> Value {
        send_json(
            ws,
            &json!({"type": "send_message", "channelId": self.channel, "content": "Movie night?", "poll": poll}),
        )
        .await;
        let events = drain_messages(ws).await;
        of_type(&events, "message")[0]["message"].clone()
    }

    async fn get(&self, user: &(String, String), path: &str) -> (u16, Value) {
        let response = reqwest::Client::new()
            .get(format!("{}/api{path}", self.base))
            .bearer_auth(&user.1)
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    /// The poll on the message, from the user's newest page of the channel.
    async fn poll_in_history(&self, user: &(String, String), message_id: &str) -> Value {
        let (status, page) = self
            .get(user, &format!("/channels/{}/messages", self.channel))
            .await;
        assert_eq!(status, 200);
        let items = page["items"].as_array().unwrap();
        items.iter().find(|m| m["id"] == message_id).unwrap()["poll"].clone()
    }

    async fn votes(&self, message_id: &str) -> Vec<(String, i64)> {
        sqlx::query_as(
            "SELECT user_id, answer FROM poll_votes WHERE message_id = ? ORDER BY user_id, answer",
        )
        .bind(message_id)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn ended_at(&self, message_id: &str) -> Option<String> {
        sqlx::query_scalar("SELECT ended_at FROM polls WHERE message_id = ?")
            .bind(message_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

async fn vote(ws: &mut WsStream, message_id: &str, answers: &[usize]) -> Vec<Value> {
    send_json(
        ws,
        &json!({"type": "poll_vote", "messageId": message_id, "answers": answers}),
    )
    .await;
    drain_messages(ws).await
}

fn errors(events: &[Value]) -> Vec<String> {
    of_type(events, "error")
        .iter()
        .map(|e| e["message"].as_str().unwrap().to_string())
        .collect()
}

/// A poll goes out as the usual message: its content the question, its poll without results.
/// History, search and the poll's own address carry it too.
#[tokio::test]
async fn a_poll_is_a_message_whose_content_is_the_question() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;

    let sent = json!({ "question": "  Movie night?  ", "answers": [" Friday", "Saturday "], "durationHours": 4 });
    let message = s.post(&mut alice, sent).await;
    let id = message["id"].as_str().unwrap();
    assert_eq!(message["content"], "Movie night?");
    let poll = &message["poll"];
    assert_eq!(poll["question"], "Movie night?");
    assert_eq!(poll["answers"], json!(["Friday", "Saturday"]));
    assert_eq!(
        (
            poll["multi"].clone(),
            poll["ended"].clone(),
            poll["voterCount"].clone()
        ),
        (json!(false), json!(false), json!(0))
    );
    assert!(poll.get("results").is_none());
    let ends = chrono::DateTime::parse_from_rfc3339(poll["endsAt"].as_str().unwrap()).unwrap();
    let minutes = (ends.with_timezone(&chrono::Utc) - chrono::Utc::now()).num_minutes();
    assert!((235..=240).contains(&minutes), "ends in {minutes} minutes");

    let heard = drain_messages(&mut bob).await;
    assert_eq!(of_type(&heard, "message")[0]["message"]["poll"], *poll);
    // Its links aren't unfurled, nor its question: the card shows it.
    assert!(of_type(&heard, "message_embeds").is_empty());

    assert_eq!(s.poll_in_history(&s.bob, id).await, *poll);
    let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
        .bind(&s.channel)
        .fetch_one(&s.pool)
        .await
        .unwrap();
    let (_, found) = s
        .get(
            &s.bob,
            &format!("/servers/{server_id}/messages/search?q=movie"),
        )
        .await;
    assert_eq!(found["items"][0]["poll"]["question"], "Movie night?");
    assert_eq!(
        s.get(&s.bob, &format!("/messages/{id}/poll")).await,
        (200, poll.clone())
    );

    // Messages that aren't polls have none.
    send_json(
        &mut alice,
        &json!({"type": "send_message", "channelId": s.channel, "content": "plain"}),
    )
    .await;
    let events = drain_messages(&mut alice).await;
    let plain = &of_type(&events, "message")[0]["message"];
    assert!(plain.get("poll").is_none());
    assert_eq!(
        s.get(
            &s.bob,
            &format!("/messages/{}/poll", plain["id"].as_str().unwrap())
        )
        .await
        .0,
        404
    );
}

#[tokio::test]
async fn a_poll_that_breaks_the_rules_is_refused_and_not_stored() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let attachment =
        common::create_test_attachment(&s.pool, &s.alice.0, "a.png", "image/png").await;
    let dm = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')",
    )
    .bind(&dm)
    .bind(&s.alice.0)
    .bind(&s.bob.0)
    .execute(&s.pool)
    .await
    .unwrap();

    let cases = [
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q", "poll": poll(&["only"], false)}),
            "A poll has 2 to 10 answers",
        ),
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q", "poll": poll(&["Yes", "yes "], false)}),
            "Each answer can be given only once",
        ),
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q", "poll": poll(&["a", ""], false)}),
            "An answer can't be empty",
        ),
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q",
                "poll": {"question": "q", "answers": ["a", "b"], "durationHours": 2}}),
            "Pick one of the durations",
        ),
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q",
                "poll": {"question": " ", "answers": ["a", "b"]}}),
            "Ask a question",
        ),
        (
            json!({"type": "send_message", "channelId": s.channel, "content": "q", "attachmentIds": [attachment],
                "poll": poll(&["a", "b"], false)}),
            "A poll can't carry files",
        ),
        // Channels only: a DM is end-to-end encrypted.
        (
            json!({"type": "send_message", "channelId": dm, "content": "q", "poll": poll(&["a", "b"], false)}),
            "Channel not found",
        ),
    ];
    for (event, refusal) in cases {
        send_json(&mut alice, &event).await;
        let events = drain_messages(&mut alice).await;
        assert_eq!(errors(&events), [refusal]);
        assert!(of_type(&events, "message").is_empty());
    }
    // Someone from another server.
    let mut dave = ws_connect(&s.base, &s.dave.1).await;
    drain_messages(&mut dave).await;
    send_json(&mut dave, &json!({"type": "send_message", "channelId": s.channel, "content": "q", "poll": poll(&["a", "b"], false)})).await;
    assert_eq!(
        errors(&drain_messages(&mut dave).await),
        ["Not a member of this server"]
    );

    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM polls")
        .fetch_one(&s.pool)
        .await
        .unwrap();
    let messages: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages")
        .fetch_one(&s.pool)
        .await
        .unwrap();
    assert_eq!((stored, messages), (0, 0));
}

/// A vote counts, a second one replaces it and an empty one takes it back. Voters get each
/// answer's votes, everyone else only how many have voted.
#[tokio::test]
async fn a_vote_a_change_and_a_removal() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let mut carol = s.join(&s.carol).await;
    let message = s
        .post(&mut alice, poll(&["Friday", "Saturday"], false))
        .await;
    let id = message["id"].as_str().unwrap();
    drain_messages(&mut bob).await;
    drain_messages(&mut carol).await;

    let heard = vote(&mut bob, id, &[0]).await;
    let results = of_type(&heard, "poll_results");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["channelId"], s.channel.as_str());
    assert_eq!(results[0]["voterCount"], 1);
    assert_eq!(results[0]["ended"], false);
    assert_eq!(
        results[0]["results"],
        json!([{"count": 1, "voterIds": [s.bob.0]}, {"count": 0, "voterIds": []}])
    );
    assert_eq!(of_type(&heard, "poll_update")[0]["voterCount"], 1);
    for others in [&mut alice, &mut carol] {
        let heard = drain_messages(others).await;
        assert!(of_type(&heard, "poll_results").is_empty());
        let update = of_type(&heard, "poll_update");
        assert_eq!(update.len(), 1);
        assert_eq!(
            *update[0],
            json!({"type": "poll_update", "messageId": id, "channelId": s.channel, "voterCount": 1})
        );
    }
    assert_eq!(s.votes(id).await, [(s.bob.0.clone(), 0)]);

    // A change replaces the vote.
    let heard = vote(&mut bob, id, &[1]).await;
    assert_eq!(
        counts(&of_type(&heard, "poll_results")[0]["results"]),
        [0, 1]
    );
    assert_eq!(s.votes(id).await, [(s.bob.0.clone(), 1)]);
    assert_eq!(
        of_type(&drain_messages(&mut carol).await, "poll_update")[0]["voterCount"],
        1
    );

    // Taken back: no results for bob any more, and his connections are told so.
    let heard = vote(&mut bob, id, &[]).await;
    assert!(of_type(&heard, "poll_results").is_empty());
    let updates = of_type(&heard, "poll_update");
    assert!(updates.iter().all(|u| u["voterCount"] == 0));
    assert!(updates.iter().any(|u| u["voted"] == false));
    assert!(s.votes(id).await.is_empty());
    let carol_heard = drain_messages(&mut carol).await;
    assert!(of_type(&carol_heard, "poll_update")
        .iter()
        .all(|u| u.get("voted").is_none()));
    assert!(s.poll_in_history(&s.bob, id).await.get("results").is_none());
}

#[tokio::test]
async fn single_choice_takes_one_answer_and_multiple_choice_more() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let mut carol = s.join(&s.carol).await;
    let single = s.post(&mut alice, poll(&["a", "b", "c"], false)).await;
    let single = single["id"].as_str().unwrap();
    let multi = s.post(&mut alice, poll(&["a", "b", "c"], true)).await;
    let multi = multi["id"].as_str().unwrap();
    drain_messages(&mut bob).await;

    assert_eq!(
        errors(&vote(&mut bob, single, &[0, 1]).await),
        ["This poll takes one answer"]
    );
    assert_eq!(
        errors(&vote(&mut bob, single, &[3]).await),
        ["Pick answers from the poll"]
    );
    assert_eq!(
        errors(&vote(&mut bob, multi, &[1, 1]).await),
        ["Pick answers from the poll"]
    );
    assert!(s.votes(single).await.is_empty() && s.votes(multi).await.is_empty());

    let heard = vote(&mut bob, multi, &[2, 0]).await;
    let results = &of_type(&heard, "poll_results")[0];
    assert_eq!(
        (counts(&results["results"]), results["voterCount"].clone()),
        (vec![1, 0, 1], json!(1))
    );
    drain_messages(&mut carol).await;
    let heard = vote(&mut carol, multi, &[2]).await;
    let results = &of_type(&heard, "poll_results")[0];
    assert_eq!(
        (counts(&results["results"]), results["voterCount"].clone()),
        (vec![1, 0, 2], json!(2))
    );
    // bob voted, so he gets the new counts too.
    assert_eq!(
        counts(&of_type(&drain_messages(&mut bob).await, "poll_results")[0]["results"]),
        [1, 0, 2]
    );
}

/// Before the end, only voters see the counts and who chose what, in history and in events; at
/// the end everyone does, and no one votes after.
#[tokio::test]
async fn results_go_to_voters_and_to_everyone_at_the_end() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let mut carol = s.join(&s.carol).await;
    let mut erin = s.join(&s.erin).await;
    let message = s
        .post(&mut alice, poll(&["Friday", "Saturday"], false))
        .await;
    let id = message["id"].as_str().unwrap();
    vote(&mut bob, id, &[0]).await;

    let carols = drain_messages(&mut carol).await;
    assert!(of_type(&carols, "poll_results").is_empty());
    let hidden = s.poll_in_history(&s.carol, id).await;
    assert_eq!(hidden["voterCount"], 1);
    assert!(hidden.get("results").is_none());
    assert!(s
        .get(&s.carol, &format!("/messages/{id}/poll"))
        .await
        .1
        .get("results")
        .is_none());
    assert_eq!(
        counts(&s.poll_in_history(&s.bob, id).await["results"]),
        [1, 0]
    );

    // Once carol votes, she sees them, and bob sees hers.
    let heard = vote(&mut carol, id, &[1]).await;
    let results = &of_type(&heard, "poll_results")[0]["results"];
    assert_eq!(
        *results,
        json!([{"count": 1, "voterIds": [s.bob.0]}, {"count": 1, "voterIds": [s.carol.0]}])
    );
    assert_eq!(
        counts(&of_type(&drain_messages(&mut bob).await, "poll_results")[0]["results"]),
        [1, 1]
    );
    assert_eq!(
        counts(&s.poll_in_history(&s.carol, id).await["results"]),
        [1, 1]
    );
    assert!(of_type(&drain_messages(&mut erin).await, "poll_results").is_empty());

    // Ended early by its author: everyone in the channel gets the results.
    send_json(&mut alice, &json!({"type": "poll_end", "messageId": id})).await;
    for ws in [&mut alice, &mut bob, &mut carol, &mut erin] {
        let heard = drain_messages(ws).await;
        let ended = of_type(&heard, "poll_results");
        assert_eq!(ended.len(), 1);
        assert_eq!(
            (ended[0]["ended"].clone(), counts(&ended[0]["results"])),
            (json!(true), vec![1, 1])
        );
    }
    let after = s.poll_in_history(&s.erin, id).await;
    assert_eq!(
        (after["ended"].clone(), counts(&after["results"])),
        (json!(true), vec![1, 1])
    );

    assert_eq!(
        errors(&vote(&mut erin, id, &[0]).await),
        ["This poll has ended"]
    );
    assert_eq!(
        errors(&vote(&mut bob, id, &[]).await),
        ["This poll has ended"]
    );
    assert_eq!(s.votes(id).await.len(), 2);
}

#[tokio::test]
async fn only_members_vote() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let message = s.post(&mut alice, poll(&["a", "b"], false)).await;
    let id = message["id"].as_str().unwrap();
    let mut dave = ws_connect(&s.base, &s.dave.1).await;
    drain_messages(&mut dave).await;

    let heard = vote(&mut dave, id, &[0]).await;
    assert_eq!(errors(&heard), ["Not a member of this server"]);
    assert!(of_type(&heard, "poll_results").is_empty());
    assert!(s.votes(id).await.is_empty());
    assert_eq!(s.get(&s.dave, &format!("/messages/{id}/poll")).await.0, 403);
}

/// Someone who voted and then left the server hears no more of the results.
#[tokio::test]
async fn a_voter_who_left_gets_no_more_results() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let mut carol = s.join(&s.carol).await;
    let message = s.post(&mut alice, poll(&["a", "b"], false)).await;
    let id = message["id"].as_str().unwrap();
    vote(&mut bob, id, &[0]).await;
    sqlx::query("DELETE FROM memberships WHERE user_id = ?")
        .bind(&s.bob.0)
        .execute(&s.pool)
        .await
        .unwrap();

    drain_messages(&mut carol).await;
    vote(&mut carol, id, &[1]).await;
    assert!(of_type(&drain_messages(&mut bob).await, "poll_results").is_empty());
}

#[tokio::test]
async fn the_author_or_an_admin_ends_a_poll_early() {
    let s = setup().await;
    let mut bob = s.join(&s.bob).await;
    let mut carol = s.join(&s.carol).await;
    let mut erin = s.join(&s.erin).await;
    let mut alice = s.join(&s.alice).await;
    let mut dave = ws_connect(&s.base, &s.dave.1).await;
    drain_messages(&mut dave).await;

    let first = s.post(&mut bob, poll(&["a", "b"], false)).await;
    let first = first["id"].as_str().unwrap();
    drain_messages(&mut carol).await;

    send_json(&mut carol, &json!({"type": "poll_end", "messageId": first})).await;
    let heard = drain_messages(&mut carol).await;
    assert_eq!(
        errors(&heard),
        ["Only the poll's author or an admin can end it"]
    );
    assert!(of_type(&heard, "poll_results").is_empty());
    send_json(&mut dave, &json!({"type": "poll_end", "messageId": first})).await;
    assert_eq!(
        errors(&drain_messages(&mut dave).await),
        ["Not a member of this server"]
    );
    assert_eq!(s.ended_at(first).await, None);

    // An admin.
    drain_messages(&mut erin).await;
    send_json(&mut erin, &json!({"type": "poll_end", "messageId": first})).await;
    assert_eq!(
        of_type(&drain_messages(&mut erin).await, "poll_results")[0]["ended"],
        true
    );
    assert!(s.ended_at(first).await.is_some());

    // Its author.
    let second = s.post(&mut bob, poll(&["a", "b"], false)).await;
    let second = second["id"].as_str().unwrap();
    send_json(&mut bob, &json!({"type": "poll_end", "messageId": second})).await;
    assert_eq!(
        of_type(&drain_messages(&mut bob).await, "poll_results")[0]["ended"],
        true
    );
    assert!(s.ended_at(second).await.is_some());

    // The owner.
    let third = s.post(&mut bob, poll(&["a", "b"], false)).await;
    let third = third["id"].as_str().unwrap();
    drain_messages(&mut alice).await;
    send_json(&mut alice, &json!({"type": "poll_end", "messageId": third})).await;
    assert_eq!(
        of_type(&drain_messages(&mut alice).await, "poll_results")[0]["ended"],
        true
    );
    assert!(s.ended_at(third).await.is_some());
}

/// The poll's time is up: its timer ends it and everyone in the channel gets the results, without
/// anyone asking. Test deployments take a duration in seconds.
#[tokio::test]
async fn a_poll_ends_on_time() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let message = s
        .post(
            &mut alice,
            json!({ "question": "Quick?", "answers": ["yes", "no"], "durationSeconds": 2 }),
        )
        .await;
    let id = message["id"].as_str().unwrap();
    let ends_at = message["poll"]["endsAt"].as_str().unwrap().to_string();
    drain_messages(&mut bob).await;
    vote(&mut bob, id, &[0]).await;

    let ended = wait_for(&mut alice, "poll_results", 4)
        .await
        .expect("the results at the end");
    assert_eq!(ended["ended"], true);
    assert_eq!(counts(&ended["results"]), [1, 0]);
    assert!(chrono::Utc::now() >= chrono::DateTime::parse_from_rfc3339(&ends_at).unwrap());
    assert_eq!(s.ended_at(id).await.as_deref(), Some(ends_at.as_str()));
    assert_eq!(
        errors(&vote(&mut bob, id, &[1]).await),
        ["This poll has ended"]
    );
}

/// Timers live in memory: at startup the open polls get theirs again, and one whose time passed
/// while the server was down ends at once.
#[tokio::test]
async fn open_polls_are_timed_again_at_startup() {
    let s = setup().await;
    let mut bob = s.join(&s.bob).await;
    let now = chrono::Utc::now();
    let at = |seconds: i64| {
        (now + chrono::TimeDelta::seconds(seconds))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
    };
    for (id, ends_at, ended_at) in [
        ("past", at(-60), None),
        ("soon", at(2), None),
        ("over", at(-60), Some(at(-90))),
    ] {
        sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'q', ?)")
            .bind(id)
            .bind(&s.channel)
            .bind(&s.alice.0)
            .bind(now.to_rfc3339())
            .execute(&s.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO polls (message_id, question, answers, multi, ends_at, ended_at) VALUES (?, 'q', '[\"a\",\"b\"]', 0, ?, ?)")
            .bind(id)
            .bind(&ends_at)
            .bind(ended_at)
            .execute(&s.pool)
            .await
            .unwrap();
    }

    assert_eq!(flux_server::polls::resume(&s.state).await.unwrap(), 2);
    let first = wait_for(&mut bob, "poll_results", 2)
        .await
        .expect("the poll whose time passed");
    assert_eq!(
        (first["messageId"].clone(), first["ended"].clone()),
        (json!("past"), json!(true))
    );
    assert!(s.ended_at("soon").await.is_none());
    let second = wait_for(&mut bob, "poll_results", 4)
        .await
        .expect("the poll that ends soon");
    assert_eq!(second["messageId"], "soon");
    assert_eq!(s.ended_at("soon").await, Some(at(2)));
    assert_eq!(s.ended_at("over").await, Some(at(-90)));
}

#[tokio::test]
async fn a_poll_cannot_be_edited_and_goes_with_its_message() {
    let s = setup().await;
    let mut alice = s.join(&s.alice).await;
    let mut bob = s.join(&s.bob).await;
    let message = s.post(&mut alice, poll(&["a", "b"], false)).await;
    let id = message["id"].as_str().unwrap();
    vote(&mut bob, id, &[1]).await;

    send_json(
        &mut alice,
        &json!({"type": "edit_message", "messageId": id, "content": "Something else?"}),
    )
    .await;
    assert_eq!(
        errors(&drain_messages(&mut alice).await),
        ["A poll can't be edited"]
    );
    let content: String = sqlx::query_scalar("SELECT content FROM messages WHERE id = ?")
        .bind(id)
        .fetch_one(&s.pool)
        .await
        .unwrap();
    assert_eq!(content, "Movie night?");

    send_json(
        &mut alice,
        &json!({"type": "delete_message", "messageId": id}),
    )
    .await;
    drain_messages(&mut alice).await;
    let left: (i64, i64) =
        sqlx::query_as("SELECT (SELECT COUNT(*) FROM polls), (SELECT COUNT(*) FROM poll_votes)")
            .fetch_one(&s.pool)
            .await
            .unwrap();
    assert_eq!(left, (0, 0));
    assert_eq!(
        errors(&vote(&mut bob, id, &[0]).await),
        ["That poll was deleted"]
    );
}
