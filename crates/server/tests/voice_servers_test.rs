//! Several voice servers (src/voice_servers.rs): admins choose one for a channel and a default for
//! the community, everyone in a call is on the same one, a call in progress follows a new choice,
//! and one that doesn't answer or that an app can't reach is passed over.

mod common;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use common::livekit::{fake_livekit, Shared};
use common::ws_helpers::{drain_messages, send_json, ws_connect, WsStream};
use flux_server::config::Config;
use flux_server::voice_servers::VoiceServer;
use flux_server::AppState;
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::SqlitePool;

const SECRET: &str = "secret-that-is-at-least-256-bits-long-for-hmac";

type User = (String, String);

/// A community with a voice channel, on a server with its own LiveKit ("noah") and another one
/// ("trevor").
struct World {
    base: String,
    pool: SqlitePool,
    state: Arc<AppState>,
    noah: (String, Shared),
    trevor: (String, Shared),
    id: String,
    lounge: String,
    admin: User,
    member: User,
}

fn config(noah: &str, trevor: &str) -> Config {
    Config {
        livekit_url: noah.into(),
        livekit_api_key: "noah-key".into(),
        livekit_api_secret: SECRET.into(),
        livekit_id: "noah".into(),
        livekit_name: "Noah's".into(),
        voice_servers: vec![VoiceServer {
            id: "trevor".into(),
            name: "Trevor's".into(),
            url: trevor.into(),
            api_url: String::new(),
            api_key: "trevor-key".into(),
            api_secret: SECRET.into(),
            stream_upload_kbps: 500_000,
        }],
        ..common::test_config()
    }
}

async fn serve(state: Arc<AppState>) -> String {
    let app = flux_server::routes::build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    base
}

async fn world() -> World {
    let noah = fake_livekit().await;
    let trevor = fake_livekit().await;
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), config(&noah.0, &trevor.0));
    let base = serve(state.clone()).await;
    let admin = common::create_test_user(&pool, "alice").await;
    let member = common::create_test_user(&pool, "carol").await;
    let id = common::create_test_server(&pool, &admin.0, "Friends").await;
    common::add_member(&pool, &member.0, &id, "member").await;
    let lounge = common::create_voice_channel(&pool, &id, "Lounge").await;
    World { base, pool, state, noah, trevor, id, lounge, admin, member }
}

impl World {
    async fn call(&self, user: &User, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        let answer = reqwest::Client::new()
            .request(method, format!("{}/api{path}", self.base))
            .bearer_auth(&user.1)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = answer.status();
        (status, answer.json().await.unwrap_or_default())
    }

    /// Asks for a token as an app that reaches both voice servers.
    async fn token(&self, user: &User) -> (StatusCode, Value) {
        let body = json!({ "channelId": self.lounge, "stream": true, "voiceHosts": [self.noah.0, self.trevor.0] });
        self.call(user, Method::POST, "/voice/token", body).await
    }

    /// Asks for a token as an app from before there were several.
    async fn old_token(&self, user: &User) -> (StatusCode, Value) {
        self.call(user, Method::POST, "/voice/token", json!({ "channelId": self.lounge })).await
    }

    /// Where a token for `user` leads now.
    async fn url(&self, user: &User) -> String {
        let (status, token) = self.token(user).await;
        assert_eq!(status, StatusCode::OK, "{token}");
        token["url"].as_str().unwrap().to_string()
    }

    async fn choose(&self, user: &User, choice: Value) -> (StatusCode, Value) {
        let path = format!("/servers/{}/channels/{}", self.id, self.lounge);
        self.call(user, Method::PATCH, &path, json!({ "voiceServer": choice })).await
    }

    async fn choose_default(&self, user: &User, choice: Value) -> (StatusCode, Value) {
        self.call(user, Method::PATCH, &format!("/servers/{}", self.id), json!({ "voiceServer": choice })).await
    }

    async fn join(&self, user: &User) -> WsStream {
        let mut ws = ws_connect(&self.base, &user.1).await;
        self.say(&mut ws, "join").await;
        ws
    }

    /// Returns what the gateway had sent by the time it was handled.
    async fn say(&self, ws: &mut WsStream, action: &str) -> Vec<Value> {
        send_json(ws, &json!({"type": "voice_state_update", "channelId": self.lounge, "action": action, "e2ee": 1})).await;
        drain_messages(ws).await
    }

    /// One look at `id`'s rooms, as the sweeper takes it.
    async fn sweep(&self, id: &str) -> Vec<(String, String)> {
        let servers = &self.state.voice_servers;
        let client = servers.get(id).unwrap().client().unwrap();
        let channels: HashSet<String> = [self.lounge.clone()].into_iter().collect();
        flux_server::voice_access::sweep(&client, id, servers, &self.state.gateway, &self.state.voice_access, &channels)
            .await
            .unwrap()
    }
}

fn put(livekit: &Shared, room: &str, user: &User) {
    livekit.lock().unwrap().rooms.entry(room.into()).or_default().push(user.0.clone());
}

/// Who signed a token: the API key LiveKit looks its secret up by.
fn signed_by(jwt: &Value) -> String {
    let payload = jwt.as_str().unwrap().split('.').nth(1).unwrap();
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    claims["iss"].as_str().unwrap().to_string()
}

fn has(events: &[Value], kind: &str) -> bool {
    events.iter().any(|event| event["type"] == kind)
}

#[tokio::test]
async fn calls_go_where_the_channel_says_then_the_community_then_the_first() {
    let w = world().await;
    let (_, token) = w.token(&w.member).await;
    assert_eq!((&token["url"], &token["screenUrl"]), (&json!(w.noah.0), &json!(w.noah.0)));
    assert_eq!(signed_by(&token["token"]), "noah-key");
    assert_eq!(token["streamUploadKbps"], 24_000);

    // The default is for calls that start after: this one is empty but was just placed.
    assert_eq!(w.choose_default(&w.admin, json!("trevor")).await.0, StatusCode::OK);
    assert_eq!(w.url(&w.member).await, w.noah.0);
    w.state.voice_servers.forget(&w.lounge);
    let (_, token) = w.token(&w.member).await;
    assert_eq!((&token["url"], &token["screenUrl"]), (&json!(w.trevor.0), &json!(w.trevor.0)));
    for name in ["token", "screenToken", "streamToken"] {
        assert_eq!(signed_by(&token[name]), "trevor-key", "{name}");
    }
    assert_eq!(token["streamUploadKbps"], 500_000);

    // The channel's own choice comes before the default, for an empty call at once.
    let (status, channel) = w.choose(&w.admin, json!("noah")).await;
    assert_eq!((status, &channel["voiceServer"]), (StatusCode::OK, &json!("noah")));
    assert_eq!(w.url(&w.member).await, w.noah.0);
    // Cleared: the default again.
    let (_, channel) = w.choose(&w.admin, Value::Null).await;
    assert_eq!(channel["voiceServer"], Value::Null);
    assert_eq!(w.url(&w.member).await, w.trevor.0);
    // A change of something else leaves the choice alone.
    w.choose(&w.admin, json!("noah")).await;
    let path = format!("/servers/{}/channels/{}", w.id, w.lounge);
    let (_, channel) = w.call(&w.admin, Method::PATCH, &path, json!({ "name": "den" })).await;
    assert_eq!((&channel["name"], &channel["voiceServer"]), (&json!("den"), &json!("noah")));
}

#[tokio::test]
async fn only_admins_choose_and_only_a_server_there_is() {
    let w = world().await;
    assert_eq!(w.choose(&w.member, json!("trevor")).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.choose_default(&w.member, json!("trevor")).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.choose(&w.admin, json!("elsewhere")).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(w.choose_default(&w.admin, json!("elsewhere")).await.0, StatusCode::BAD_REQUEST);

    // Running a room lets a member rename it, not say whose computer it is on.
    let room = common::create_room(&w.pool, &w.id, "Room 1", &w.member.0).await;
    let path = format!("/servers/{}/channels/{room}", w.id);
    assert_eq!(w.call(&w.member, Method::PATCH, &path, json!({ "name": "mine" })).await.0, StatusCode::OK);
    for choice in [json!("trevor"), Value::Null] {
        let (status, _) = w.call(&w.member, Method::PATCH, &path, json!({ "voiceServer": choice })).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let text = common::create_text_channel(&w.pool, &w.id, "general").await;
    let path = format!("/servers/{}/channels/{text}", w.id);
    assert_eq!(w.call(&w.admin, Method::PATCH, &path, json!({ "voiceServer": "trevor" })).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn everyone_in_a_call_is_on_the_same_server() {
    let w = world().await;
    w.choose_default(&w.admin, json!("trevor")).await;
    // An old app reaches only the first, so a call it starts is there, for everyone.
    let (status, token) = w.old_token(&w.member).await;
    assert_eq!((status, &token["url"]), (StatusCode::OK, &json!(w.noah.0)));
    // Its connection to the gateway comes after: whoever asks meanwhile finds the call there too.
    assert_eq!(w.url(&w.admin).await, w.noah.0);
    let mut carol = w.join(&w.member).await;
    assert_eq!(w.url(&w.admin).await, w.noah.0);
    w.say(&mut carol, "leave").await;
    w.state.voice_servers.forget(&w.lounge);

    // One a new app starts is where admins want it, and an old app is told why it can't join.
    assert_eq!(w.url(&w.admin).await, w.trevor.0);
    let _alice = w.join(&w.admin).await;
    let (status, refused) = w.old_token(&w.member).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(refused["error"].as_str().unwrap().contains("Update Flux"), "{refused}");
    // One that names other addresses is no better off; one that takes any is.
    let hosts = |hosts: Value| json!({ "channelId": w.lounge, "voiceHosts": hosts });
    let (status, _) = w.call(&w.member, Method::POST, "/voice/token", hosts(json!(["wss://elsewhere.example"]))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, token) = w.call(&w.member, Method::POST, "/voice/token", hosts(json!(["*"]))).await;
    assert_eq!(token["url"], json!(w.trevor.0));
}

#[tokio::test]
async fn two_people_joining_at_once_get_the_same_server() {
    let w = world().await;
    w.choose_default(&w.admin, json!("trevor")).await;
    for _ in 0..10 {
        w.state.voice_servers.forget(&w.lounge);
        let (new, old) = tokio::join!(w.token(&w.admin), w.old_token(&w.member));
        // Whoever came first placed it. The old app either did, or can't join.
        match old.0 {
            StatusCode::OK => assert_eq!((&new.1["url"], &old.1["url"]), (&json!(w.noah.0), &json!(w.noah.0))),
            status => assert_eq!((status, &new.1["url"]), (StatusCode::CONFLICT, &json!(w.trevor.0))),
        }
    }
}

#[tokio::test]
async fn a_new_choice_moves_the_call_and_the_old_server_is_cleared() {
    let w = world().await;
    assert_eq!(w.url(&w.admin).await, w.noah.0);
    let mut alice = w.join(&w.admin).await;
    let mut carol = w.join(&w.member).await;
    for user in [&w.admin, &w.member] {
        put(&w.noah.1, &w.lounge, user);
    }
    drain_messages(&mut alice).await;
    drain_messages(&mut carol).await;

    // The community's default is for calls to come.
    w.choose_default(&w.admin, json!("trevor")).await;
    assert!(!has(&drain_messages(&mut carol).await, "voice_server_changed"));
    assert_eq!(w.url(&w.member).await, w.noah.0);

    // The channel's own moves it, and everyone hears.
    w.choose(&w.admin, json!("trevor")).await;
    for ws in [&mut alice, &mut carol] {
        let events = drain_messages(ws).await;
        assert!(events.contains(&json!({"type": "voice_server_changed", "channelId": w.lounge})), "{events:?}");
        let update = events.iter().find(|e| e["type"] == "channel_update").unwrap();
        assert_eq!(update["voiceServer"], "trevor");
        // Nobody left: no one's sidebar or sounds have it.
        assert!(!has(&events, "voice_join_leave"));
    }
    assert_eq!(w.url(&w.admin).await, w.trevor.0);
    put(&w.trevor.1, &w.lounge, &w.admin);

    // Whoever is still on the old server goes with the second look; the new one is left alone.
    assert_eq!(w.sweep("noah").await, vec![]);
    let gone: HashSet<String> = w.sweep("noah").await.into_iter().map(|(_, identity)| identity).collect();
    assert_eq!(gone, HashSet::from([w.admin.0.clone(), w.member.0.clone()]));
    for _ in 0..2 {
        assert_eq!(w.sweep("trevor").await, vec![]);
    }

    // The same choice again, or the default when it is that, moves nothing.
    drain_messages(&mut carol).await;
    w.choose(&w.admin, json!("trevor")).await;
    w.choose(&w.admin, Value::Null).await;
    assert!(!has(&drain_messages(&mut carol).await, "voice_server_changed"));

    // Leaving takes them out of the one the call is on now.
    put(&w.trevor.1, &w.lounge, &w.member);
    w.say(&mut carol, "leave").await;
    let expected = (w.lounge.clone(), w.member.0.clone());
    for _ in 0..100 {
        if w.trevor.1.lock().unwrap().removed.contains(&expected) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(w.trevor.1.lock().unwrap().removed.contains(&expected));
}

#[tokio::test]
async fn a_server_that_doesnt_answer_is_passed_over() {
    let w = world().await;
    w.trevor.1.lock().unwrap().down = true;
    w.choose_default(&w.admin, json!("trevor")).await;
    assert_eq!(w.url(&w.member).await, w.noah.0);
    let mut carol = w.join(&w.member).await;
    // Choosing it is kept for later calls, but takes nobody out of this one.
    assert_eq!(w.choose(&w.admin, json!("trevor")).await.0, StatusCode::OK);
    assert!(!has(&drain_messages(&mut carol).await, "voice_server_changed"));
    assert_eq!(w.url(&w.member).await, w.noah.0);

    let (status, list) = w.call(&w.member, Method::GET, "/voice/servers", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    // Names only: no addresses, no keys.
    assert_eq!(
        list,
        json!([{"id": "noah", "name": "Noah's", "up": true}, {"id": "trevor", "name": "Trevor's", "up": false}])
    );
}

#[tokio::test]
async fn the_first_down_too_is_passed_over_and_with_none_up_the_choice_stands() {
    let w = world().await;
    w.noah.1.lock().unwrap().down = true;
    assert_eq!(w.url(&w.member).await, w.trevor.0);
    // An old app can only be sent to the first.
    let w = world().await;
    w.noah.1.lock().unwrap().down = true;
    assert_eq!(w.old_token(&w.member).await.1["url"], json!(w.noah.0));

    let w = world().await;
    w.choose_default(&w.admin, json!("trevor")).await;
    w.noah.1.lock().unwrap().down = true;
    w.trevor.1.lock().unwrap().down = true;
    assert_eq!(w.url(&w.member).await, w.trevor.0);
}

#[tokio::test]
async fn a_call_is_where_it_was_after_a_restart() {
    let w = world().await;
    w.choose(&w.admin, json!("trevor")).await;
    assert_eq!(w.url(&w.member).await, w.trevor.0);
    // The choice changes while the server is down, so only what it kept says where the call is.
    sqlx::query("UPDATE channels SET voice_server = NULL").execute(&w.pool).await.unwrap();
    let state = common::test_state(w.pool.clone(), config(&w.noah.0, &w.trevor.0));
    state.voice_servers.restore(&w.pool).await.unwrap();
    let w = World { base: serve(state.clone()).await, state, ..w };
    // Nobody is back on the gateway yet, but they are still talking there.
    assert_eq!(w.url(&w.admin).await, w.trevor.0);
    put(&w.trevor.1, &w.lounge, &w.member);
    let _carol = w.join(&w.member).await;
    assert_eq!(w.url(&w.admin).await, w.trevor.0);
    for _ in 0..2 {
        assert_eq!(w.sweep("trevor").await, vec![]);
    }
}

#[tokio::test]
async fn a_choice_of_a_server_since_taken_away_counts_as_none() {
    let w = world().await;
    w.choose(&w.admin, json!("trevor")).await;
    let alone = Config { voice_servers: Vec::new(), ..config(&w.noah.0, &w.trevor.0) };
    let state = common::test_state(w.pool.clone(), alone);
    state.voice_servers.restore(&w.pool).await.unwrap();
    let w = World { base: serve(state.clone()).await, state, ..w };
    assert_eq!(w.url(&w.member).await, w.noah.0);
    assert_eq!(w.old_token(&w.member).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_deleted_channels_rooms_go_from_the_server_its_call_was_on() {
    let w = world().await;
    w.choose(&w.admin, json!("trevor")).await;
    assert_eq!(w.url(&w.member).await, w.trevor.0);
    let path = format!("/servers/{}/channels/{}", w.id, w.lounge);
    w.call(&w.admin, Method::DELETE, &path, Value::Null).await;
    for _ in 0..100 {
        if w.trevor.1.lock().unwrap().deleted.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let deleted: HashSet<String> = w.trevor.1.lock().unwrap().deleted.iter().cloned().collect();
    assert_eq!(deleted, HashSet::from([w.lounge.clone(), format!("{}:screen", w.lounge)]));
}

#[tokio::test]
async fn choices_are_in_the_audit_log_by_name_and_reach_the_apps() {
    let w = world().await;
    let mut carol = ws_connect(&w.base, &w.member.1).await;
    drain_messages(&mut carol).await;
    w.choose_default(&w.admin, json!("trevor")).await;
    w.choose(&w.admin, json!("trevor")).await;
    w.choose(&w.admin, Value::Null).await;
    let events = drain_messages(&mut carol).await;
    let updated = events.iter().find(|e| e["type"] == "server_updated").unwrap();
    assert_eq!(updated["voiceServer"], "trevor");
    let (_, servers) = w.call(&w.member, Method::GET, "/servers", Value::Null).await;
    assert_eq!(servers[0]["voiceServer"], "trevor");

    let (_, log) = w.call(&w.admin, Method::GET, &format!("/servers/{}/audit-log", w.id), Value::Null).await;
    let entries: Vec<(&Value, &Value)> =
        log["items"].as_array().unwrap().iter().map(|e| (&e["action"], &e["details"]["voiceServer"])).collect();
    assert_eq!(
        entries,
        vec![
            (&json!("channel_update"), &json!({"from": "Trevor's", "to": null})),
            (&json!("channel_update"), &json!({"from": null, "to": "Trevor's"})),
            (&json!("server_update"), &json!({"from": null, "to": "Trevor's"})),
        ]
    );
}
