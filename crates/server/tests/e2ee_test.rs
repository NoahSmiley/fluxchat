//! End-to-end encrypted calls (docs/E2EE.md): the server orders each call's
//! MLS group changes and relays the opaque messages, only between the voice
//! connections in the call.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use flux_server::e2ee::E2eeTiming;
use flux_server::ws::gateway::{GatewayState, Outbox, OutboxReceiver, DEFAULT_OUTBOX_LIMIT};
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::Duration;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

/// Long enough never to fire within a test.
const NEVER: u64 = 60_000;

struct Person {
    id: String,
    ws: WsStream,
}

/// A server with a voice channel and four members, alice the owner.
struct Setup {
    base: String,
    pool: SqlitePool,
    server_id: String,
    channel: String,
    tokens: Vec<(String, String, String)>,
}

impl Setup {
    async fn new(config: Config) -> Self {
        let (base, pool) = start_server_with(config).await;
        let mut tokens = Vec::new();
        for name in ["alice", "bob", "cara", "dave"] {
            let (id, token) = common::create_test_user(&pool, name).await;
            tokens.push((name.to_string(), id, token));
        }
        let server_id = common::create_test_server(&pool, &tokens[0].1, "S").await;
        for (_, id, _) in &tokens[1..] {
            common::add_member(&pool, id, &server_id, "member").await;
        }
        let channel = common::create_voice_channel(&pool, &server_id, "Lounge").await;
        Self {
            base,
            pool,
            server_id,
            channel,
            tokens,
        }
    }

    /// Relay timings in milliseconds.
    fn config(ready_deadline_ms: u64, repropose_ms: u64) -> Config {
        Config {
            e2ee: E2eeTiming {
                ready_deadline: Duration::from_millis(ready_deadline_ms),
                repropose_after: Duration::from_millis(repropose_ms),
            },
            ..common::test_config()
        }
    }

    async fn timed(ready_deadline_ms: u64, repropose_ms: u64) -> Self {
        Self::new(Self::config(ready_deadline_ms, repropose_ms)).await
    }

    fn token(&self, name: &str) -> &str {
        &self.tokens.iter().find(|t| t.0 == name).unwrap().2
    }

    async fn connect(&self, name: &str) -> Person {
        let (_, id, token) = self.tokens.iter().find(|t| t.0 == name).unwrap();
        Person {
            id: id.clone(),
            ws: ws_connect(&self.base, token).await,
        }
    }
}

fn is_e2ee(event: &Value) -> bool {
    event["type"]
        .as_str()
        .is_some_and(|t| t.starts_with("e2ee_"))
}

/// The e2ee events that arrive within `window`.
async fn e2ee_within(ws: &mut WsStream, window: Duration) -> Vec<Value> {
    let deadline = Instant::now() + window;
    let mut events = Vec::new();
    while let Ok(Some(Ok(message))) = tokio::time::timeout_at(deadline, ws.next()).await {
        if let Message::Text(text) = message {
            let event: Value = serde_json::from_str(&text).unwrap();
            if is_e2ee(&event) {
                events.push(event);
            }
        }
    }
    events
}

/// The next e2ee event, which must be a `kind`.
async fn expect(ws: &mut WsStream, kind: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let event: Value = serde_json::from_str(&text).unwrap();
                if is_e2ee(&event) {
                    assert_eq!(event["type"], kind, "{event}");
                    return event;
                }
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("no {kind}: {other:?}"),
        }
    }
}

/// Asserts no e2ee event arrives for `ms`.
async fn quiet_for(ws: &mut WsStream, ms: u64) {
    let events = e2ee_within(ws, Duration::from_millis(ms)).await;
    assert!(events.is_empty(), "unexpected: {events:?}");
}

async fn quiet(ws: &mut WsStream) {
    quiet_for(ws, 300).await;
}

async fn join(ws: &mut WsStream, channel: &str) {
    send_json(
        ws,
        &json!({"type": "voice_state_update", "channelId": channel, "action": "join", "e2ee": 1}),
    )
    .await;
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

async fn reset(ws: &mut WsStream, channel: &str, key_package: &str) {
    send_json(
        ws,
        &json!({"type": "e2ee_reset", "channelId": channel, "keyPackage": key_package}),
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

/// Joins the call and sends a key package named after the person.
async fn enter(person: &mut Person, channel: &str, name: &str) {
    join(&mut person.ws, channel).await;
    key_package(&mut person.ws, channel, &format!("kp-{name}")).await;
}

/// Alice creates the group in `channel` and adds bob: both at epoch 1, keys
/// in use, nothing in flight.
async fn call_of_two(alice: &mut Person, bob: &mut Person, channel: &str) {
    enter(alice, channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(bob, channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;
    commit(&mut alice.ws, channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob.ws, "e2ee_welcome").await;
    ready(&mut alice.ws, channel, 1).await;
    ready(&mut bob.ws, channel, 1).await;
    expect(&mut alice.ws, "e2ee_execute").await;
    expect(&mut bob.ws, "e2ee_execute").await;
}

#[tokio::test]
async fn the_first_one_in_creates_the_group() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    let created = expect(&mut alice.ws, "e2ee_create").await;
    assert_eq!(
        created,
        json!({"type": "e2ee_create", "channelId": s.channel})
    );
    // Alone, nothing else to do; and nobody outside the call hears of it.
    quiet(&mut alice.ws).await;
    quiet(&mut bob.ws).await;
}

#[tokio::test]
async fn a_joiner_is_proposed_to_the_members() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;

    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(
        proposals,
        json!({"type": "e2ee_proposals", "channelId": s.channel, "epoch": 0,
               "add": [{"userId": bob.id, "keyPackage": "kp-bob"}], "remove": []})
    );
    // Not a member yet: the joiner waits for the welcome.
    quiet(&mut bob.ws).await;
}

#[tokio::test]
async fn the_first_commit_for_the_epoch_wins() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    let mut cara = s.connect("cara").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    enter(&mut cara, &s.channel, "cara").await;
    for member in [&mut alice, &mut bob] {
        let proposals = expect(&mut member.ws, "e2ee_proposals").await;
        assert_eq!(proposals["epoch"], 1);
        assert_eq!(proposals["add"][0]["userId"], cara.id);
    }

    // Made in the wrong epoch, or adding cara without her welcome: ignored.
    commit(
        &mut alice.ws,
        &s.channel,
        0,
        "commit-stale",
        Some("welcome-stale"),
    )
    .await;
    commit(&mut alice.ws, &s.channel, 1, "commit-no-welcome", None).await;
    quiet(&mut alice.ws).await;

    commit(
        &mut bob.ws,
        &s.channel,
        1,
        "commit-bob",
        Some("welcome-bob"),
    )
    .await;
    let committed = expect(&mut bob.ws, "e2ee_commit").await;
    assert_eq!(
        committed,
        json!({"type": "e2ee_commit", "channelId": s.channel, "epoch": 2, "commit": "commit-bob"})
    );
    // Too late: the epoch has moved on.
    commit(
        &mut alice.ws,
        &s.channel,
        1,
        "commit-alice",
        Some("welcome-alice"),
    )
    .await;

    let committed = expect(&mut alice.ws, "e2ee_commit").await;
    assert_eq!(committed["commit"], "commit-bob");
    assert_eq!(committed["epoch"], 2);
    let welcomed = expect(&mut cara.ws, "e2ee_welcome").await;
    assert_eq!(
        welcomed,
        json!({"type": "e2ee_welcome", "channelId": s.channel, "epoch": 2, "welcome": "welcome-bob"})
    );
    quiet(&mut alice.ws).await;
    quiet(&mut bob.ws).await;
    quiet(&mut cara.ws).await;
}

#[tokio::test]
async fn keys_go_into_use_once_everyone_is_ready() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;
    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob.ws, "e2ee_welcome").await;

    ready(&mut alice.ws, &s.channel, 1).await;
    // Ready for some other epoch doesn't count.
    ready(&mut bob.ws, &s.channel, 7).await;
    quiet(&mut alice.ws).await;
    quiet(&mut bob.ws).await;

    ready(&mut bob.ws, &s.channel, 1).await;
    for member in [&mut alice, &mut bob] {
        let executed = expect(&mut member.ws, "e2ee_execute").await;
        assert_eq!(
            executed,
            json!({"type": "e2ee_execute", "channelId": s.channel, "epoch": 1})
        );
    }
}

#[tokio::test]
async fn keys_go_into_use_at_the_deadline_without_everyone_ready() {
    let s = Setup::timed(400, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;

    let committed_at = Instant::now();
    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob.ws, "e2ee_welcome").await;
    ready(&mut alice.ws, &s.channel, 1).await;
    // Bob never says ready.

    let executed = expect(&mut alice.ws, "e2ee_execute").await;
    assert!(committed_at.elapsed() >= Duration::from_millis(400));
    assert_eq!(executed["epoch"], 1);
    expect(&mut bob.ws, "e2ee_execute").await;
}

#[tokio::test]
async fn proposals_go_again_until_a_commit_comes() {
    let s = Setup::timed(NEVER, 300).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    let first = expect(&mut alice.ws, "e2ee_proposals").await;
    let again = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(first, again);

    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    quiet_for(&mut alice.ws, 700).await;
}

#[tokio::test]
async fn a_change_waits_for_the_one_in_flight() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    let mut cara = s.connect("cara").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;

    enter(&mut cara, &s.channel, "cara").await;
    quiet(&mut alice.ws).await;

    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob.ws, "e2ee_welcome").await;
    // Still the first change: its keys aren't in use yet.
    quiet(&mut alice.ws).await;

    ready(&mut alice.ws, &s.channel, 1).await;
    ready(&mut bob.ws, &s.channel, 1).await;
    for member in [&mut alice, &mut bob] {
        expect(&mut member.ws, "e2ee_execute").await;
        let proposals = expect(&mut member.ws, "e2ee_proposals").await;
        assert_eq!(
            proposals,
            json!({"type": "e2ee_proposals", "channelId": s.channel, "epoch": 1,
                   "add": [{"userId": cara.id, "keyPackage": "kp-cara"}], "remove": []})
        );
    }
    quiet(&mut cara.ws).await;
}

#[tokio::test]
async fn a_member_who_leaves_mid_change_goes_out_next() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    let mut cara = s.connect("cara").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    enter(&mut cara, &s.channel, "cara").await;
    expect(&mut alice.ws, "e2ee_proposals").await;
    expect(&mut bob.ws, "e2ee_proposals").await;
    leave(&mut bob.ws, &s.channel).await;

    // The change in flight goes on without bob...
    commit(&mut alice.ws, &s.channel, 1, "commit-2", Some("welcome-2")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut cara.ws, "e2ee_welcome").await;
    ready(&mut alice.ws, &s.channel, 2).await;
    ready(&mut cara.ws, &s.channel, 2).await;
    // ...not waiting for his ready (the deadline never fires here)...
    for member in [&mut alice, &mut cara] {
        expect(&mut member.ws, "e2ee_execute").await;
        // ...then takes him out.
        let proposals = expect(&mut member.ws, "e2ee_proposals").await;
        assert_eq!(
            proposals,
            json!({"type": "e2ee_proposals", "channelId": s.channel, "epoch": 2,
                   "add": [], "remove": [bob.id]})
        );
    }
    quiet(&mut bob.ws).await;
}

#[tokio::test]
async fn when_the_last_member_leaves_the_first_joiner_waiting_creates_the_group() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    let mut cara = s.connect("cara").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;
    enter(&mut cara, &s.channel, "cara").await;

    leave(&mut alice.ws, &s.channel).await;
    let created = expect(&mut bob.ws, "e2ee_create").await;
    assert_eq!(created["channelId"], s.channel);
    let proposals = expect(&mut bob.ws, "e2ee_proposals").await;
    assert_eq!(
        proposals,
        json!({"type": "e2ee_proposals", "channelId": s.channel, "epoch": 0,
               "add": [{"userId": cara.id, "keyPackage": "kp-cara"}], "remove": []})
    );
    quiet(&mut cara.ws).await;
    quiet(&mut alice.ws).await;
}

#[tokio::test]
async fn a_reset_takes_the_member_out_and_back_in() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    reset(&mut bob.ws, &s.channel, "kp-bob-again").await;
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(
        proposals,
        json!({"type": "e2ee_proposals", "channelId": s.channel, "epoch": 1,
               "add": [{"userId": bob.id, "keyPackage": "kp-bob-again"}], "remove": [bob.id]})
    );
    // Bob's group state is broken: he only gets the welcome.
    quiet(&mut bob.ws).await;

    commit(&mut alice.ws, &s.channel, 1, "commit-2", Some("welcome-2")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    let welcomed = expect(&mut bob.ws, "e2ee_welcome").await;
    assert_eq!(welcomed["epoch"], 2);
    assert_eq!(welcomed["welcome"], "welcome-2");
}

#[tokio::test]
async fn a_key_package_from_a_member_is_a_reset() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    key_package(&mut alice.ws, &s.channel, "kp-alice-again").await;
    let proposals = expect(&mut bob.ws, "e2ee_proposals").await;
    assert_eq!(proposals["add"][0]["keyPackage"], "kp-alice-again");
    assert_eq!(proposals["remove"], json!([alice.id]));
    quiet(&mut alice.ws).await;
}

#[tokio::test]
async fn only_participants_of_the_call_are_heard() {
    let s = Setup::timed(NEVER, NEVER).await;
    let other_channel = common::create_voice_channel(&s.pool, &s.server_id, "Other").await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    let mut cara = s.connect("cara").await;
    let mut dave = s.connect("dave").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    // Bob is in another call; dave in none.
    enter(&mut bob, &other_channel, "bob").await;
    expect(&mut bob.ws, "e2ee_create").await;
    key_package(&mut bob.ws, &s.channel, "kp-bob").await;
    key_package(&mut dave.ws, &s.channel, "kp-dave").await;
    reset(&mut dave.ws, &s.channel, "kp-dave").await;
    quiet(&mut alice.ws).await;

    enter(&mut cara, &s.channel, "cara").await;
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(
        proposals["add"],
        json!([{"userId": cara.id, "keyPackage": "kp-cara"}])
    );

    // A commit from outside the call wins nothing.
    commit(&mut dave.ws, &s.channel, 0, "forged", Some("forged")).await;
    commit(&mut bob.ws, &s.channel, 0, "forged", Some("forged")).await;
    ready(&mut dave.ws, &s.channel, 0).await;
    quiet(&mut alice.ws).await;
    quiet(&mut cara.ws).await;

    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    assert_eq!(
        expect(&mut cara.ws, "e2ee_welcome").await["welcome"],
        "welcome-1"
    );
    quiet(&mut dave.ws).await;
}

#[tokio::test]
async fn events_go_only_to_the_connection_in_the_call() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    // Alice's other window or device, not in the call.
    let mut alice_elsewhere = ws_connect(&s.base, s.token("alice")).await;
    let mut bob = s.connect("bob").await;

    enter(&mut alice, &s.channel, "alice").await;
    expect(&mut alice.ws, "e2ee_create").await;
    enter(&mut bob, &s.channel, "bob").await;
    expect(&mut alice.ws, "e2ee_proposals").await;
    quiet(&mut alice_elsewhere).await;

    // Nor may that connection act for her.
    commit(
        &mut alice_elsewhere,
        &s.channel,
        0,
        "forged",
        Some("forged"),
    )
    .await;
    quiet(&mut bob.ws).await;

    commit(&mut alice.ws, &s.channel, 0, "commit-1", Some("welcome-1")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob.ws, "e2ee_welcome").await;
    quiet(&mut alice_elsewhere).await;
}

#[tokio::test]
async fn joining_another_connection_into_the_call_replaces_the_first() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    // Bob joins from another device; that device is now his place in the call.
    let mut bob_phone = Person {
        id: bob.id.clone(),
        ws: ws_connect(&s.base, s.token("bob")).await,
    };
    join(&mut bob_phone.ws, &s.channel).await;
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(proposals["remove"], json!([bob.id]));
    key_package(&mut bob_phone.ws, &s.channel, "kp-bob-phone").await;
    commit(&mut alice.ws, &s.channel, 1, "commit-2", None).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    ready(&mut alice.ws, &s.channel, 2).await;
    expect(&mut alice.ws, "e2ee_execute").await;
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(proposals["add"][0]["keyPackage"], "kp-bob-phone");
    commit(&mut alice.ws, &s.channel, 2, "commit-3", Some("welcome-3")).await;
    expect(&mut alice.ws, "e2ee_commit").await;
    expect(&mut bob_phone.ws, "e2ee_welcome").await;
    quiet(&mut bob.ws).await;

    // Still one participant, still in his place in line.
    let mut dave = s.connect("dave").await;
    let on_connect = drain_messages(&mut dave.ws).await;
    let last_state = on_connect
        .iter()
        .find(|m| m["type"] == "voice_state" && m["channelId"] == s.channel)
        .expect("voice_state");
    let ids: Vec<&str> = last_state["participants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["userId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [alice.id.as_str(), bob.id.as_str()]);
    // The first device leaving now changes nothing.
    leave(&mut bob.ws, &s.channel).await;
    quiet(&mut alice.ws).await;
}

#[tokio::test]
async fn a_join_without_e2ee_is_refused() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    drain_messages(&mut alice.ws).await;

    send_json(
        &mut alice.ws,
        &json!({"type": "voice_state_update", "channelId": s.channel, "action": "join"}),
    )
    .await;
    key_package(&mut alice.ws, &s.channel, "kp-alice").await;
    let msgs = drain_messages(&mut alice.ws).await;
    assert!(
        msgs.iter().any(|m| m["type"] == "error"
            && m["message"] == "Calls are end-to-end encrypted. Update Flux to join."),
        "{msgs:?}"
    );
    assert!(
        !msgs
            .iter()
            .any(|m| m["type"] == "voice_state" || is_e2ee(m)),
        "{msgs:?}"
    );
}

#[tokio::test]
async fn moving_rooms_leaves_the_old_room_and_its_call() {
    let s = Setup::new(Config {
        room_cleanup_delay_secs: 0,
        ..Setup::config(NEVER, NEVER)
    })
    .await;
    let alice_id = s.tokens[0].1.clone();
    let room_a = common::create_room(&s.pool, &s.server_id, "Room 1", &alice_id).await;
    let room_b = common::create_room(&s.pool, &s.server_id, "Room 2", &alice_id).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &room_a).await;
    drain_messages(&mut bob.ws).await;

    // Straight from A to B, with no leave first.
    enter(&mut alice, &room_b, "alice").await;
    let created = expect(&mut alice.ws, "e2ee_create").await;
    assert_eq!(created["channelId"], room_b);

    let mut msgs = vec![expect(&mut bob.ws, "e2ee_proposals").await];
    msgs.extend(drain_messages(&mut bob.ws).await);
    assert_eq!(
        msgs[0],
        json!({"type": "e2ee_proposals", "channelId": room_a, "epoch": 1, "add": [], "remove": [alice_id]})
    );
    assert!(
        msgs.iter().any(|m| m["type"] == "voice_join_leave"
            && m["action"] == "leave"
            && m["channelId"] == room_a
            && m["userId"] == alice_id),
        "the leave is announced: {msgs:?}"
    );
    assert!(
        msgs.iter().any(|m| m["type"] == "room_creator_changed"
            && m["channelId"] == room_a
            && m["creatorId"] == bob.id),
        "the room passes to bob: {msgs:?}"
    );
    assert!(
        msgs.iter().any(|m| m["type"] == "voice_state"
            && m["channelId"] == room_a
            && m["participants"].as_array().unwrap().len() == 1),
        "{msgs:?}"
    );

    // Bob follows; A is empty and closes (after the cleanup's recheck).
    enter(&mut bob, &room_b, "bob").await;
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(proposals["channelId"], room_b);
    let gone = async {
        loop {
            let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels WHERE id = ?")
                .bind(&room_a)
                .fetch_one(&s.pool)
                .await
                .unwrap();
            if left == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), gone)
        .await
        .expect("room A is cleaned up");
}

#[tokio::test]
async fn an_admin_move_takes_them_out_of_the_call_at_once() {
    let s = Setup::timed(NEVER, NEVER).await;
    let target = common::create_voice_channel(&s.pool, &s.server_id, "Elsewhere").await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    let moved = reqwest::Client::new()
        .post(format!(
            "{}/api/servers/{}/rooms/{}/move",
            s.base, s.server_id, s.channel
        ))
        .bearer_auth(s.token("alice"))
        .json(&json!({"userId": bob.id, "targetChannelId": target}))
        .send()
        .await
        .unwrap();
    assert_eq!(moved.status(), 204);

    // Out of the group before his app does anything.
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(proposals["remove"], json!([bob.id]));
    let msgs = drain_messages(&mut bob.ws).await;
    assert!(
        msgs.iter()
            .any(|m| m["type"] == "room_force_move" && m["targetChannelId"] == target),
        "{msgs:?}"
    );
    // A forged commit from the moved user is no longer heard.
    commit(&mut bob.ws, &s.channel, 1, "forged", None).await;
    quiet(&mut alice.ws).await;

    // His app follows: the old leave is a no-op, the new join a new call.
    leave(&mut bob.ws, &s.channel).await;
    enter(&mut bob, &target, "bob").await;
    assert_eq!(
        expect(&mut bob.ws, "e2ee_create").await["channelId"],
        target
    );
}

#[tokio::test]
async fn a_disconnect_leaves_the_call() {
    let s = Setup::timed(NEVER, NEVER).await;
    let mut alice = s.connect("alice").await;
    let mut bob = s.connect("bob").await;
    call_of_two(&mut alice, &mut bob, &s.channel).await;

    bob.ws.close(None).await.unwrap();
    let proposals = expect(&mut alice.ws, "e2ee_proposals").await;
    assert_eq!(proposals["remove"], json!([bob.id]));
}

// The gateway reports every way out of a call to the relay.

async fn connection(gw: &GatewayState, user_id: &str) -> (u64, OutboxReceiver) {
    let (tx, rx) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
    let id = gw.next_client_id();
    gw.register(id, user_id.into(), user_id.into(), tx, "online".into())
        .await;
    (id, rx)
}

/// Alice and bob in a group at epoch 1 in `vc1`.
async fn gateway_call(gw: &GatewayState) -> (u64, u64) {
    let (alice, _) = connection(gw, "alice").await;
    let (bob, _) = connection(gw, "bob").await;
    gw.voice_join(alice, "vc1", None).await;
    gw.voice_join(bob, "vc1", None).await;
    let relay = &gw.e2ee;
    relay.key_package("vc1", "alice", alice, "kp-a".into());
    relay.key_package("vc1", "bob", bob, "kp-b".into());
    relay.commit("vc1", "alice", alice, 0, "c".into(), Some("w".into()));
    assert_eq!(
        relay.group("vc1"),
        Some((vec!["alice".to_string(), "bob".to_string()], 1))
    );
    (alice, bob)
}

#[tokio::test]
async fn deleting_a_voice_channel_ends_its_call() {
    let gw = GatewayState::default();
    gateway_call(&gw).await;
    gw.clear_voice_channel("vc1").await;
    assert_eq!(gw.e2ee.group("vc1"), None);
}

#[tokio::test]
async fn leaving_by_any_way_ends_the_call_with_the_last_one() {
    let gw = GatewayState::default();
    let (alice, bob) = gateway_call(&gw).await;
    // A move to another channel, then a dropped connection.
    let left = gw.voice_join(alice, "vc2", None).await.expect("left vc1");
    assert_eq!(left.channel_id, "vc1");
    assert!(gw.e2ee.group("vc1").is_some());
    gw.unregister(bob).await;
    assert_eq!(gw.e2ee.group("vc1"), None);
}

#[tokio::test]
async fn a_rejoin_of_the_same_channel_is_not_a_leave() {
    let gw = GatewayState::default();
    let (alice, _) = gateway_call(&gw).await;
    assert!(gw.voice_join(alice, "vc1", None).await.is_none());
    assert_eq!(gw.e2ee.group("vc1").unwrap().0.len(), 2);
}

#[tokio::test]
async fn closing_the_last_connection_ends_the_call() {
    let gw = GatewayState::default();
    let (alice, _) = connection(&gw, "alice").await;
    gw.voice_join(alice, "vc1", None).await;
    gw.e2ee.key_package("vc1", "alice", alice, "kp-a".into());
    assert!(gw.e2ee.group("vc1").is_some());
    gw.voice_leave(alice).await;
    assert_eq!(gw.e2ee.group("vc1"), None);
}
