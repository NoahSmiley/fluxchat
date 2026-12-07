//! Voice grace (S10): a connection in a call that drops keeps its seat for a while, with no change
//! anyone sees; the same person coming back on a new connection takes it over (with `resume`, its
//! MLS leaf too, so nothing re-keys); otherwise they leave as they did before. Explicit leaves,
//! admin moves and signed-out sessions stay immediate.

mod common;

use common::ws_helpers::{drain_messages, send_json, ws_connect, WsStream};
use flux_server::config::Config;
use flux_server::e2ee::E2eeTiming;
use flux_server::AppState;
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

/// Long enough never to fire within a test.
const NEVER: Duration = Duration::from_secs(60);

fn config(grace_ms: u64) -> Config {
    Config {
        voice_grace: Duration::from_millis(grace_ms),
        e2ee: E2eeTiming {
            ready_deadline: NEVER,
            repropose_after: NEVER,
        },
        ..common::test_config()
    }
}

/// A server with a voice channel and four members, alice the owner; with its state at hand.
struct Setup {
    base: String,
    pool: SqlitePool,
    state: Arc<AppState>,
    server_id: String,
    channel: String,
    people: Vec<(String, String, String)>,
}

impl Setup {
    async fn new(config: Config) -> Self {
        let pool = common::setup_test_db().await;
        let state = common::test_state(pool.clone(), config);
        let app = flux_server::routes::build_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut people = Vec::new();
        for name in ["alice", "bob", "cara", "dave"] {
            let (id, token) = common::create_test_user(&pool, name).await;
            people.push((name.to_string(), id, token));
        }
        let server_id = common::create_test_server(&pool, &people[0].1, "S").await;
        for (_, id, _) in &people[1..] {
            common::add_member(&pool, id, &server_id, "member").await;
        }
        let channel = common::create_voice_channel(&pool, &server_id, "Lounge").await;
        Self {
            base,
            pool,
            state,
            server_id,
            channel,
            people,
        }
    }

    fn id(&self, name: &str) -> String {
        self.people.iter().find(|p| p.0 == name).unwrap().1.clone()
    }

    fn token(&self, name: &str) -> String {
        self.people.iter().find(|p| p.0 == name).unwrap().2.clone()
    }

    async fn connect(&self, name: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, &self.token(name)).await;
        drain_messages(&mut ws).await;
        ws
    }
}

fn is_call_event(event: &Value) -> bool {
    let kind = event["type"].as_str().unwrap_or_default();
    kind == "voice_state" || kind == "voice_join_leave" || kind.starts_with("e2ee_")
}

/// Every event that arrives within `ms`.
async fn events_within(ws: &mut WsStream, ms: u64) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_millis(ms);
    let mut events = Vec::new();
    while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(deadline, ws.next()).await {
        if let Message::Text(text) = frame {
            events.push(serde_json::from_str(&text).unwrap());
        }
    }
    events
}

/// Asserts that nothing about the call (who is in it, its keys) arrives within `ms`.
async fn nothing_about_the_call(ws: &mut WsStream, ms: u64) {
    let events: Vec<Value> = events_within(ws, ms)
        .await
        .into_iter()
        .filter(is_call_event)
        .collect();
    assert!(events.is_empty(), "unexpected: {events:?}");
}

/// The next event of type `kind`, within 3 seconds; what came before it is kept in `seen`.
async fn next(ws: &mut WsStream, kind: &str, seen: &mut Vec<Value>) -> Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let event: Value = serde_json::from_str(&text).unwrap();
                if event["type"] == kind {
                    return event;
                }
                seen.push(event);
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("no {kind}: {other:?} after {seen:?}"),
        }
    }
}

/// The next e2ee event, which must be a `kind`.
async fn expect(ws: &mut WsStream, kind: &str) -> Value {
    let event = next_e2ee(ws, &mut Vec::new()).await;
    assert_eq!(event["type"], kind, "{event}");
    event
}

async fn next_e2ee(ws: &mut WsStream, seen: &mut Vec<Value>) -> Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let event: Value = serde_json::from_str(&text).unwrap();
                if event["type"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("e2ee_")
                {
                    return event;
                }
                seen.push(event);
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("no e2ee event: {other:?}"),
        }
    }
}

async fn join(ws: &mut WsStream, channel: &str, resume: bool) {
    let mut event =
        json!({"type": "voice_state_update", "channelId": channel, "action": "join", "e2ee": 1});
    if resume {
        event["resume"] = json!(true);
    }
    send_json(ws, &event).await;
}

async fn leave(ws: &mut WsStream, channel: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": channel, "action": "leave"}),
    )
    .await;
}

async fn key_package(ws: &mut WsStream, channel: &str, key_package: &str) {
    send_json(
        ws,
        &json!({"type": "e2ee_key_package", "channelId": channel, "keyPackage": key_package}),
    )
    .await;
}

async fn commit(ws: &mut WsStream, channel: &str, epoch: u64, commit: &str, welcome: Option<&str>) {
    let mut event =
        json!({"type": "e2ee_commit", "channelId": channel, "epoch": epoch, "commit": commit});
    if let Some(welcome) = welcome {
        event["welcome"] = json!(welcome);
    }
    send_json(ws, &event).await;
}

async fn ready(ws: &mut WsStream, channel: &str, epoch: u64) {
    send_json(
        ws,
        &json!({"type": "e2ee_ready", "channelId": channel, "epoch": epoch}),
    )
    .await;
}

/// Alice creates the call's group and adds bob: both at epoch 1, keys in use, nothing in flight,
/// and what joining sent read.
async fn call_of_two(alice: &mut WsStream, bob: &mut WsStream, channel: &str) {
    join(alice, channel, false).await;
    key_package(alice, channel, "kp-alice").await;
    expect(alice, "e2ee_create").await;
    join(bob, channel, false).await;
    key_package(bob, channel, "kp-bob").await;
    expect(alice, "e2ee_proposals").await;
    commit(alice, channel, 0, "commit-1", Some("welcome-1")).await;
    expect(alice, "e2ee_commit").await;
    expect(bob, "e2ee_welcome").await;
    ready(alice, channel, 1).await;
    ready(bob, channel, 1).await;
    expect(alice, "e2ee_execute").await;
    expect(bob, "e2ee_execute").await;
    drain_messages(alice).await;
    drain_messages(bob).await;
}

/// The user ids in the latest `voice_state` for `channel` among `events`.
fn in_call(events: &[Value], channel: &str) -> Option<Vec<String>> {
    events
        .iter()
        .rev()
        .find(|e| e["type"] == "voice_state" && e["channelId"] == channel)
        .map(|e| {
            e["participants"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p["userId"].as_str().unwrap().to_string())
                .collect()
        })
}

#[tokio::test]
async fn a_dropped_connection_resumes_its_seat_and_leaf_unannounced() {
    let s = Setup::new(config(1000)).await;
    let mut alice = s.connect("alice").await;
    let bob = s.connect("bob").await;
    let mut bob = bob;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    // The phone's socket dies (it changed networks).
    drop(bob);
    nothing_about_the_call(&mut alice, 300).await;

    // It comes back on a new connection, which is told it still has its seat.
    let mut phone = ws_connect(&s.base, &s.token("bob")).await;
    let hello = drain_messages(&mut phone).await;
    assert_eq!(
        in_call(&hello, &s.channel),
        Some(vec![s.id("alice"), s.id("bob")])
    );
    join(&mut phone, &s.channel, true).await;
    // Nothing announced, nothing re-keyed, through the end of the grace and after.
    nothing_about_the_call(&mut alice, 1300).await;
    nothing_about_the_call(&mut phone, 100).await;

    // The leaf is the new connection's: the relay's messages go to it, and it may commit.
    let mut cara = s.connect("cara").await;
    join(&mut cara, &s.channel, false).await;
    key_package(&mut cara, &s.channel, "kp-cara").await;
    expect(&mut alice, "e2ee_proposals").await;
    let proposals = expect(&mut phone, "e2ee_proposals").await;
    assert_eq!(proposals["epoch"], 1);
    commit(&mut phone, &s.channel, 1, "commit-2", Some("welcome-2")).await;
    assert_eq!(
        expect(&mut alice, "e2ee_commit").await["commit"],
        "commit-2"
    );
    assert_eq!(
        expect(&mut cara, "e2ee_welcome").await["welcome"],
        "welcome-2"
    );

    // Still in the same place in line.
    let mut dave = ws_connect(&s.base, &s.token("dave")).await;
    assert_eq!(
        in_call(&drain_messages(&mut dave).await, &s.channel),
        Some(vec![s.id("alice"), s.id("bob"), s.id("cara")])
    );
}

#[tokio::test]
async fn what_the_call_sent_while_the_seat_waited_reaches_the_resumed_connection() {
    let s = Setup::new(config(3000)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;
    drop(bob);

    // Cara joins while bob is away: he is still in the group, so the change waits for him.
    let mut cara = s.connect("cara").await;
    join(&mut cara, &s.channel, false).await;
    key_package(&mut cara, &s.channel, "kp-cara").await;
    expect(&mut alice, "e2ee_proposals").await;
    commit(&mut alice, &s.channel, 1, "commit-2", Some("welcome-2")).await;
    expect(&mut alice, "e2ee_commit").await;
    expect(&mut cara, "e2ee_welcome").await;
    ready(&mut alice, &s.channel, 2).await;
    ready(&mut cara, &s.channel, 2).await;
    nothing_about_the_call(&mut alice, 200).await;

    // Back: he gets what he missed, in order, and the call goes on.
    let mut phone = s.connect("bob").await;
    join(&mut phone, &s.channel, true).await;
    let missed = expect(&mut phone, "e2ee_proposals").await;
    assert_eq!(missed["epoch"], 1);
    let committed = expect(&mut phone, "e2ee_commit").await;
    assert_eq!(
        (&committed["epoch"], &committed["commit"]),
        (&json!(2), &json!("commit-2"))
    );
    ready(&mut phone, &s.channel, 2).await;
    for ws in [&mut alice, &mut cara, &mut phone] {
        assert_eq!(expect(ws, "e2ee_execute").await["epoch"], 2);
    }
}

#[tokio::test]
async fn a_plain_rejoin_within_the_grace_rekeys_without_a_leave_or_a_join() {
    let s = Setup::new(config(3000)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;
    drop(bob);

    let mut phone = s.connect("bob").await;
    join(&mut phone, &s.channel, false).await;
    key_package(&mut phone, &s.channel, "kp-bob-2").await;

    // The old leaf goes and the new key package comes in, as for any takeover...
    let mut seen = Vec::new();
    let proposals = next(&mut alice, "e2ee_proposals", &mut seen).await;
    assert_eq!(proposals["remove"], json!([s.id("bob")]));
    commit(&mut alice, &s.channel, 1, "commit-2", None).await;
    next(&mut alice, "e2ee_commit", &mut seen).await;
    ready(&mut alice, &s.channel, 2).await;
    next(&mut alice, "e2ee_execute", &mut seen).await;
    let proposals = next(&mut alice, "e2ee_proposals", &mut seen).await;
    assert_eq!(proposals["add"][0]["keyPackage"], "kp-bob-2");
    commit(&mut alice, &s.channel, 2, "commit-3", Some("welcome-3")).await;
    next(&mut alice, "e2ee_commit", &mut seen).await;
    assert_eq!(expect(&mut phone, "e2ee_welcome").await["epoch"], 3);

    // ...but nobody saw him leave and come back.
    seen.extend(events_within(&mut alice, 300).await);
    assert!(
        !seen
            .iter()
            .any(|e| e["type"] == "voice_join_leave" || e["type"] == "voice_state"),
        "{seen:?}"
    );
}

#[tokio::test]
async fn a_drop_with_no_rejoin_leaves_once_the_grace_is_over() {
    let s = Setup::new(config(600)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    let dropped = Instant::now();
    drop(bob);
    nothing_about_the_call(&mut alice, 450).await;
    // Then the leave as it came at once before: out of the group, announced, gone from the list.
    let mut seen = Vec::new();
    let left = next(&mut alice, "voice_join_leave", &mut seen).await;
    assert!(
        dropped.elapsed() >= Duration::from_millis(600),
        "{:?}",
        dropped.elapsed()
    );
    assert_eq!(
        (&left["action"], &left["userId"]),
        (&json!("leave"), &json!(s.id("bob")))
    );
    let proposals = seen
        .iter()
        .find(|e| e["type"] == "e2ee_proposals")
        .expect("bob's removal");
    assert_eq!(proposals["remove"], json!([s.id("bob")]));
    let state = next(&mut alice, "voice_state", &mut seen).await;
    assert_eq!(in_call(&[state], &s.channel), Some(vec![s.id("alice")]));
}

#[tokio::test]
async fn an_explicit_leave_is_at_once_even_from_another_connection() {
    let s = Setup::new(config(10_000)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    leave(&mut bob, &s.channel).await;
    let events = events_within(&mut alice, 500).await;
    assert!(events
        .iter()
        .any(|e| e["type"] == "voice_join_leave" && e["action"] == "leave"));
    assert!(events
        .iter()
        .any(|e| e["type"] == "e2ee_proposals" && e["remove"] == json!([s.id("bob")])));

    // Back in, then dropped: leaving from the new connection ends the waiting seat at once.
    join(&mut bob, &s.channel, false).await;
    key_package(&mut bob, &s.channel, "kp-bob-again").await;
    drain_messages(&mut alice).await;
    drop(bob);
    let mut phone = s.connect("bob").await;
    nothing_about_the_call(&mut alice, 200).await;
    leave(&mut phone, &s.channel).await;
    let events = events_within(&mut alice, 500).await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "voice_join_leave" && e["action"] == "leave"),
        "{events:?}"
    );
    assert_eq!(in_call(&events, &s.channel), Some(vec![s.id("alice")]));
}

#[tokio::test]
async fn an_admin_move_takes_a_waiting_seat_out_at_once() {
    let s = Setup::new(config(10_000)).await;
    let target = common::create_voice_channel(&s.pool, &s.server_id, "Elsewhere").await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;
    drop(bob);
    nothing_about_the_call(&mut alice, 200).await;

    let moved = reqwest::Client::new()
        .post(format!(
            "{}/api/servers/{}/rooms/{}/move",
            s.base, s.server_id, s.channel
        ))
        .bearer_auth(s.token("alice"))
        .json(&json!({"userId": s.id("bob"), "targetChannelId": target}))
        .send()
        .await
        .unwrap();
    assert_eq!(moved.status(), 204);
    let events = events_within(&mut alice, 500).await;
    assert!(events
        .iter()
        .any(|e| e["type"] == "voice_join_leave" && e["action"] == "leave"));
    assert!(events
        .iter()
        .any(|e| e["type"] == "e2ee_proposals" && e["remove"] == json!([s.id("bob")])));
}

#[tokio::test]
async fn a_signed_out_sessions_connection_leaves_its_call_at_once() {
    let s = Setup::new(config(10_000)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    s.state.gateway.close_sessions(&[s.token("bob")]).await;
    let events = events_within(&mut alice, 500).await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "voice_join_leave" && e["action"] == "leave"),
        "{events:?}"
    );
}

#[tokio::test]
async fn a_connection_closed_for_silence_keeps_its_seat_too() {
    let s = Setup::new(Config {
        gateway_ping_every: Duration::from_millis(50),
        gateway_silence_limit: Duration::from_millis(200),
        ..config(800)
    })
    .await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    // Alice keeps answering pings by reading; bob's phone went to sleep and reads nothing. Closed
    // after 200 ms of silence, his seat waits the 800 ms grace before he leaves.
    let asleep = Instant::now();
    nothing_about_the_call(&mut alice, 700).await;
    let mut seen = Vec::new();
    let left = next(&mut alice, "voice_join_leave", &mut seen).await;
    assert!(
        asleep.elapsed() >= Duration::from_millis(800),
        "{:?}",
        asleep.elapsed()
    );
    assert_eq!(left["action"], "leave");
    drop(bob);
}

#[tokio::test]
async fn resuming_from_a_connection_the_server_still_thinks_is_open_moves_the_seat_quietly() {
    let s = Setup::new(config(3000)).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    // The old socket is half open: the server hasn't noticed it is gone.
    let mut phone = s.connect("bob").await;
    join(&mut phone, &s.channel, true).await;
    nothing_about_the_call(&mut alice, 400).await;

    let mut cara = s.connect("cara").await;
    join(&mut cara, &s.channel, false).await;
    key_package(&mut cara, &s.channel, "kp-cara").await;
    expect(&mut alice, "e2ee_proposals").await;
    expect(&mut phone, "e2ee_proposals").await;
    commit(&mut phone, &s.channel, 1, "commit-2", Some("welcome-2")).await;
    expect(&mut alice, "e2ee_commit").await;
    expect(&mut cara, "e2ee_welcome").await;
    // The old connection is out of the call: it hears none of it, and its closing changes nothing.
    let old: Vec<Value> = events_within(&mut bob, 200).await;
    assert!(
        !old.iter()
            .any(|e| e["type"].as_str().unwrap().starts_with("e2ee_")),
        "{old:?}"
    );
    drop(bob);
    nothing_about_the_call(&mut alice, 600).await;
}

#[tokio::test]
async fn joining_another_room_gives_up_a_waiting_seat_at_once() {
    let s = Setup::new(config(10_000)).await;
    let other = common::create_voice_channel(&s.pool, &s.server_id, "Other").await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;
    drop(bob);

    let mut phone = s.connect("bob").await;
    join(&mut phone, &other, false).await;
    let events = events_within(&mut alice, 500).await;
    assert!(
        events.iter().any(|e| e["type"] == "voice_join_leave"
            && e["action"] == "leave"
            && e["channelId"] == s.channel),
        "{events:?}"
    );
    assert_eq!(in_call(&events, &s.channel), Some(vec![s.id("alice")]));
    assert_eq!(in_call(&events, &other), Some(vec![s.id("bob")]));
    assert!(events
        .iter()
        .any(|e| e["type"] == "e2ee_proposals" && e["remove"] == json!([s.id("bob")])));
}
