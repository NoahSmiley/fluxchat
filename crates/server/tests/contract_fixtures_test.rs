//! The contract the iPhone app is built on: one example of every gateway event and REST answer it
//! reads, and the push payload, from a real server driven the way the apps drive it, kept in
//! ios/FluxKit/Tests/FluxKitTests/Fixtures/contract/<name>.json for FluxKit's decoding tests.
//!
//! With `UPDATE_FIXTURES=1` this writes the files; otherwise it fails when what the server sends
//! differs from them. Ids, tokens and times are replaced by fixed ones (ids and tokens in the order
//! they first appear, times in time order), so the files change only when the shapes do.
//!
//!   UPDATE_FIXTURES=1 cargo test -p flux-server --test contract_fixtures_test

mod common;

use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use common::apns::{self, MockApns};
use common::ws_helpers::{send_json, start_server_with, ws_connect, WsStream};
use flux_server::config::Config;
use futures::StreamExt;
use reqwest::Method;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

/// A 2x1 PNG, as in ios/scripts/record-fixtures.mjs.
const PIXEL: &str = "89504e470d0a1a0a0000000d4948445200000002000000010806000000f478d4fa0000000d49444154789c63f8cfc0f01f0005000201e2a3e3620000000049454e44ae426082";

fn pixel() -> Vec<u8> {
    (0..PIXEL.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&PIXEL[i..i + 2], 16).unwrap())
        .collect()
}

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../ios/FluxKit/Tests/FluxKitTests/Fixtures/contract")
}

/// A stand-in for Athion's sign-in API: code `pending` isn't approved yet, any other code signs in
/// the person it names (`ana` is ana@flux.local).
async fn fake_athion() -> String {
    let app = Router::new()
        .route(
            "/api/auth/ide/initiate",
            post(|| async {
                Json(json!({"code": "a1".repeat(32), "expiresAt": "2030-01-01T00:00:00Z"}))
            }),
        )
        .route(
            "/api/auth/ide/poll",
            post(|Json(body): Json<Value>| async move {
                match body["code"].as_str().unwrap_or_default() {
                    "pending" => Json(json!({"status": "pending"})),
                    code => Json(json!({"status": "complete", "token": format!("athion-{code}")})),
                }
            }),
        )
        .route(
            "/api/auth/ide/me",
            get(|headers: HeaderMap| async move {
                let token = headers["authorization"].to_str().unwrap_or_default();
                let name = token.trim_start_matches("Bearer athion-").to_string();
                let display = format!("{}{}", name[..1].to_uppercase(), &name[1..]);
                Ok::<_, StatusCode>(Json(
                    json!({"email": format!("{name}@flux.local"), "displayName": display}),
                ))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// The server's REST API, as the apps call it.
struct Api {
    base: String,
    http: reqwest::Client,
}

impl Api {
    async fn call(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut request = self.http.request(method, format!("{}{path}", self.base));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let res = request.send().await.unwrap();
        let status = res.status().as_u16();
        let text = res.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// The answer to a call that must succeed.
    async fn ok(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Value {
        let (status, answer) = self.call(method.clone(), path, token, body).await;
        assert!(
            (200..300).contains(&status),
            "{method} {path}: {status} {answer}"
        );
        answer
    }

    async fn get(&self, path: &str, token: &str) -> Value {
        self.ok(Method::GET, path, Some(token), None).await
    }

    async fn sign_up(&self, username: &str) -> Value {
        let body = json!({"email": format!("{username}@flux.local"), "username": username});
        self.ok(Method::POST, "/api/auth/test-signup", None, Some(body))
            .await
    }

    async fn upload(&self, token: &str, bytes: Vec<u8>) -> Value {
        let boundary = "flux-fixture-boundary";
        let mut body = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"pixel.png\"\r\nContent-Type: image/png\r\n\r\n"
        )
        .into_bytes();
        body.extend(bytes);
        body.extend(format!("\r\n--{boundary}--\r\n").into_bytes());
        let res = self
            .http
            .post(format!("{}/api/upload", self.base))
            .bearer_auth(token)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        res.json().await.unwrap()
    }
}

/// A gateway connection that keeps every frame until it is asked for.
struct Gateway {
    ws: WsStream,
    frames: Vec<Value>,
}

impl Gateway {
    async fn connect(base: &str, token: &str) -> Self {
        Self {
            ws: ws_connect(base, token).await,
            frames: Vec::new(),
        }
    }

    async fn send(&mut self, event: Value) {
        send_json(&mut self.ws, &event).await;
    }

    /// The first frame of type `kind` that passes `test`, kept or still to come.
    async fn next(&mut self, kind: &str, test: impl Fn(&Value) -> bool) -> Value {
        let matches = |frame: &Value| frame["type"] == kind && test(frame);
        if let Some(at) = self.frames.iter().position(matches) {
            return self.frames.remove(at);
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            match tokio::time::timeout_at(deadline, self.ws.next()).await {
                Ok(Some(Ok(Message::Text(text)))) => {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if matches(&frame) {
                        return frame;
                    }
                    self.frames.push(frame);
                }
                Ok(Some(Ok(_))) => {}
                other => panic!("no {kind} frame: {other:?}"),
            }
        }
    }

    async fn any(&mut self, kind: &str) -> Value {
        self.next(kind, |_| true).await
    }
}

fn text(id: &Value) -> &str {
    id.as_str().unwrap()
}

/// Replaces what changes from run to run with fixed values: UUIDs (anywhere in a string, keys
/// too) and JWTs by first appearance, the times the run made (RFC 3339, within a day of now) by
/// time order, and the stand-ins' addresses. Times the test gives (an expiry in 2030) stay.
struct Normalizer {
    uuids: HashMap<String, String>,
    jwts: HashMap<String, String>,
    times: HashMap<String, String>,
    origins: Vec<(String, String)>,
    now: chrono::DateTime<chrono::Utc>,
}

fn is_uuid_at(bytes: &[u8], at: usize) -> bool {
    bytes.len() >= at + 36
        && bytes[at..at + 36]
            .iter()
            .enumerate()
            .all(|(i, &b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
            })
}

fn uuids_in(s: &str) -> Vec<String> {
    let bytes = s.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        if is_uuid_at(bytes, at) {
            found.push(s[at..at + 36].to_string());
            at += 36;
        } else {
            at += 1;
        }
    }
    found
}

fn as_time(s: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    let b = s.as_bytes();
    (b.len() >= 20 && b[4] == b'-' && b[10] == b'T')
        .then(|| chrono::DateTime::parse_from_rfc3339(s).ok())
        .flatten()
}

fn is_jwt(s: &str) -> bool {
    s.starts_with("eyJ") && s.matches('.').count() == 2
}

impl Normalizer {
    fn new(fixtures: &[(String, Value)], origins: Vec<(String, String)>) -> Self {
        let mut normalizer = Self {
            uuids: HashMap::new(),
            jwts: HashMap::new(),
            times: HashMap::new(),
            origins,
            now: chrono::Utc::now(),
        };
        let mut times = BTreeMap::new();
        for (_, value) in fixtures {
            normalizer.collect(value, &mut times);
        }
        let base = chrono::DateTime::parse_from_rfc3339("2026-12-07T12:00:00+00:00").unwrap();
        // Distinct times in time order; the same time always gets the same stand-in.
        for (i, (_, original)) in times.into_iter().enumerate() {
            let fixed = base + chrono::Duration::seconds(i as i64 + 1);
            let fixed = fixed.to_rfc3339_opts(chrono::SecondsFormat::Micros, false);
            normalizer.times.insert(original, fixed);
        }
        normalizer
    }

    fn collect_text(&mut self, s: &str, times: &mut BTreeMap<(i64, u32, String), String>) {
        if let Some(time) = as_time(s) {
            if (time.to_utc() - self.now).num_hours().abs() < 24 {
                let key = (
                    time.timestamp(),
                    time.timestamp_subsec_nanos(),
                    s.to_string(),
                );
                times.insert(key, s.to_string());
            }
        } else if is_jwt(s) {
            let next = self.jwts.len() + 1;
            self.jwts.entry(s.to_string()).or_insert_with(|| {
                use base64::Engine;
                let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(format!("{{\"fixture\":{next}}}"));
                format!("eyJhbGciOiJIUzI1NiJ9.{claims}.fixture")
            });
        } else {
            for uuid in uuids_in(s) {
                let next = self.uuids.len() + 1;
                self.uuids
                    .entry(uuid)
                    .or_insert_with(|| format!("00000000-0000-4000-8000-{next:012}"));
            }
        }
    }

    fn collect(&mut self, value: &Value, times: &mut BTreeMap<(i64, u32, String), String>) {
        match value {
            Value::String(s) => self.collect_text(s, times),
            Value::Array(items) => items.iter().for_each(|item| self.collect(item, times)),
            Value::Object(map) => {
                for (key, item) in map {
                    self.collect_text(key, times);
                    self.collect(item, times);
                }
            }
            _ => {}
        }
    }

    fn text(&self, s: &str) -> String {
        if let Some(fixed) = self.times.get(s).or_else(|| self.jwts.get(s)) {
            return fixed.clone();
        }
        let mut out = s.to_string();
        for uuid in uuids_in(s) {
            out = out.replace(&uuid, &self.uuids[&uuid]);
        }
        for (origin, fixed) in &self.origins {
            out = out.replace(origin, fixed);
        }
        out
    }

    fn value(&self, value: &Value) -> Value {
        match value {
            Value::String(s) => Value::String(self.text(s)),
            Value::Array(items) => Value::Array(items.iter().map(|i| self.value(i)).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(key, item)| (self.text(key), self.value(item)))
                    .collect::<Map<String, Value>>(),
            ),
            other => other.clone(),
        }
    }
}

/// Writes the fixtures (UPDATE_FIXTURES=1), or checks them against the files.
fn write_or_check(fixtures: Vec<(String, Value)>) {
    let dir = fixtures_dir();
    let mut on_disk: Vec<String> = std::fs::read_dir(&dir)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|name| name.ends_with(".json"))
                .collect()
        })
        .unwrap_or_default();
    on_disk.sort();
    let made: Vec<String> = fixtures
        .iter()
        .map(|(name, _)| format!("{name}.json"))
        .collect();

    if std::env::var("UPDATE_FIXTURES").as_deref() == Ok("1") {
        std::fs::create_dir_all(&dir).unwrap();
        for stale in on_disk.iter().filter(|name| !made.contains(name)) {
            std::fs::remove_file(dir.join(stale)).unwrap();
        }
        for (name, value) in &fixtures {
            let pretty = serde_json::to_string_pretty(value).unwrap() + "\n";
            std::fs::write(dir.join(format!("{name}.json")), pretty).unwrap();
        }
        return;
    }

    let mut problems = Vec::new();
    for (name, value) in &fixtures {
        let path = dir.join(format!("{name}.json"));
        match std::fs::read_to_string(&path) {
            Err(_) => problems.push(format!("{name}.json is missing")),
            Ok(file) => {
                let recorded: Value = serde_json::from_str(&file).unwrap();
                if &recorded != value {
                    problems.push(format!(
                        "{name}.json differs.\n  file:   {recorded}\n  server: {value}"
                    ));
                }
            }
        }
    }
    for stale in on_disk.iter().filter(|name| !made.contains(name)) {
        problems.push(format!("{stale} is no longer sent"));
    }
    assert!(
        problems.is_empty(),
        "The server no longer sends what the iPhone app's fixtures say. If the change is meant, \
         run UPDATE_FIXTURES=1 cargo test -p flux-server --test contract_fixtures_test and update \
         the app.\n\n{}",
        problems.join("\n\n")
    );
}

#[derive(Default)]
struct Fixtures(Vec<(String, Value)>);

impl Fixtures {
    fn save(&mut self, name: &str, value: Value) {
        assert!(
            !self.0.iter().any(|(saved, _)| saved == name),
            "{name} twice"
        );
        self.0.push((name.to_string(), value));
    }
}

#[tokio::test]
async fn the_server_sends_what_the_iphone_apps_fixtures_say() {
    let athion = fake_athion().await;
    let mock = MockApns::start().await;
    let (key_path, _) = apns::key_file();
    let config = Config {
        athion_url: athion.clone(),
        livekit_api_key: "fixturekey".into(),
        livekit_api_secret: "fixture-secret-of-at-least-32-characters".into(),
        ..apns::config(&mock, &key_path)
    };
    let (base, _pool) = start_server_with(config).await;
    let api = Api {
        base: base.clone(),
        http: reqwest::Client::new(),
    };
    let mut f = Fixtures::default();

    // Signing in: Athion's flow, then the debug build's local sign-in, which the first person uses
    // here (and so founds the community).
    let maya = api.sign_up("maya").await;
    f.save("rest-test-signup", maya.clone());
    let (maya_id, maya_token) = (
        text(&maya["user"]["id"]).to_string(),
        text(&maya["token"]).to_string(),
    );
    let tim = api.sign_up("tim").await;
    let (tim_id, tim_token) = (
        text(&tim["user"]["id"]).to_string(),
        text(&tim["token"]).to_string(),
    );
    f.save(
        "rest-get-session",
        api.get("/api/auth/get-session", &maya_token).await,
    );
    f.save(
        "rest-sso-initiate",
        api.ok(Method::POST, "/api/auth/sso/initiate", None, None)
            .await,
    );
    let pending = json!({"code": "pending"});
    f.save(
        "rest-sso-poll-pending",
        api.ok(Method::POST, "/api/auth/sso/poll", None, Some(pending))
            .await,
    );

    // The community.
    let servers = api.get("/api/servers", &maya_token).await;
    f.save("rest-servers", servers.clone());
    let server_id = text(&servers[0]["id"]).to_string();
    let channels_path = format!("/api/servers/{server_id}/channels");
    let channels = api.get(&channels_path, &maya_token).await;
    let general = channels
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "general")
        .map(|c| text(&c["id"]).to_string())
        .unwrap();
    let create = |body: Value| api.ok(Method::POST, &channels_path, Some(&maya_token), Some(body));
    let projects = create(json!({"name": "projects", "type": "category"})).await;
    let builds =
        create(json!({"name": "builds", "type": "text", "parentId": projects["id"]})).await;
    let room = create(json!({"name": "Room 1", "type": "voice", "isRoom": true})).await;
    let (projects, builds, room) = (
        text(&projects["id"]).to_string(),
        text(&builds["id"]).to_string(),
        text(&room["id"]).to_string(),
    );
    f.save("rest-channels", api.get(&channels_path, &maya_token).await);
    // Tim goes by a nickname here, so the list shows one.
    api.ok(
        Method::PUT,
        &format!("/api/servers/{server_id}/members/{tim_id}/nickname"),
        Some(&tim_token),
        Some(json!({"nickname": "Timbo"})),
    )
    .await;
    f.save(
        "rest-members",
        api.get(&format!("/api/servers/{server_id}/members"), &maya_token)
            .await,
    );
    f.save(
        "rest-emojis",
        api.get(&format!("/api/servers/{server_id}/emojis"), &maya_token)
            .await,
    );
    f.save(
        "rest-emoji-favorites",
        api.get("/api/me/emoji-favorites", &maya_token).await,
    );
    // Read state begins for both, as the phone reads it when it starts.
    api.get("/api/me/read-states", &tim_token).await;
    api.get("/api/me/read-states", &maya_token).await;

    // The gateway: maya, then tim, each in every text channel.
    let mut a = Gateway::connect(&base, &maya_token).await;
    let mut b = Gateway::connect(&base, &tim_token).await;
    f.save(
        "gateway-presence",
        a.next("presence", |e| {
            e["userId"] == tim_id && e["status"] == "online"
        })
        .await,
    );
    for g in [&mut a, &mut b] {
        for channel in [&general, &builds] {
            g.send(json!({"type": "join_channel", "channelId": channel}))
                .await;
        }
    }
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Messages.
    let say =
        |content: &str| json!({"type": "send_message", "channelId": general, "content": content});
    a.send(say("First light on the new build")).await;
    let first = b.any("message").await;
    f.save("gateway-message", first.clone());
    let first_id = text(&first["message"]["id"]).to_string();
    let mut acknowledged = say("Shipping it");
    acknowledged["nonce"] = json!("send-1");
    a.send(acknowledged).await;
    f.save(
        "gateway-message-nonce",
        a.next("message", |e| e["nonce"] == "send-1").await,
    );
    b.send(json!({"type": "add_reaction", "messageId": first_id, "emoji": "👍"}))
        .await;
    f.save("gateway-reaction_add", a.any("reaction_add").await);
    b.send(json!({"type": "typing_start", "channelId": general}))
        .await;
    f.save("gateway-typing", a.any("typing").await);
    a.send(json!({"type": "edit_message", "messageId": first_id, "content": "First light on the new build, edited"}))
        .await;
    f.save("gateway-message_edit", b.any("message_edit").await);
    let upload = api.upload(&maya_token, pixel()).await;
    f.save("rest-upload", upload.clone());
    let mut with_picture = say("With a picture");
    with_picture["attachmentIds"] = json!([upload["id"]]);
    a.send(with_picture).await;
    f.save(
        "gateway-message-attachment",
        b.next("message", |e| e["message"]["content"] == "With a picture")
            .await,
    );
    a.send(say("This one goes away")).await;
    let doomed = b
        .next("message", |e| {
            e["message"]["content"] == "This one goes away"
        })
        .await;
    a.send(json!({"type": "delete_message", "messageId": doomed["message"]["id"]}))
        .await;
    f.save("gateway-message_delete", b.any("message_delete").await);
    b.send(json!({"type": "remove_reaction", "messageId": first_id, "emoji": "👍"}))
        .await;
    f.save("gateway-reaction_remove", a.any("reaction_remove").await);
    a.send(json!({"type": "suppress_embeds", "messageId": first_id}))
        .await;
    f.save("gateway-message_embeds", b.any("message_embeds").await);
    // Over the 8,000-byte limit, without and with a nonce.
    a.send(say(&"x".repeat(9000))).await;
    f.save(
        "gateway-error",
        a.next("error", |e| e.get("nonce").is_none()).await,
    );
    let mut refused = say(&"x".repeat(9000));
    refused["nonce"] = json!("send-2");
    a.send(refused).await;
    f.save(
        "gateway-error-nonce",
        a.next("error", |e| e["nonce"] == "send-2").await,
    );

    // People.
    b.send(json!({"type": "update_status", "status": "dnd"}))
        .await;
    f.save(
        "gateway-presence-dnd",
        a.next("presence", |e| {
            e["userId"] == tim_id && e["status"] == "dnd"
        })
        .await,
    );
    b.send(json!({"type": "update_status", "status": "online"}))
        .await;
    a.next("presence", |e| {
        e["userId"] == tim_id && e["status"] == "online"
    })
    .await;
    b.send(json!({"type": "update_activity", "activity": {"name": "Factorio", "activityType": "playing"}}))
        .await;
    f.save("gateway-activity_update", a.any("activity_update").await);
    use base64::Engine;
    let picture = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(pixel())
    );
    api.ok(
        Method::PATCH,
        "/api/users/me",
        Some(&tim_token),
        Some(json!({"image": picture})),
    )
    .await;
    f.save("gateway-profile_update", a.any("profile_update").await);
    // Someone new signs in through Athion.
    let ana = api
        .ok(
            Method::POST,
            "/api/auth/sso/poll",
            None,
            Some(json!({"code": "ana"})),
        )
        .await;
    f.save("rest-sso-poll", ana.clone());
    let (ana_id, ana_token) = (
        text(&ana["user"]["id"]).to_string(),
        text(&ana["token"]).to_string(),
    );
    f.save("gateway-member_joined", a.any("member_joined").await);
    api.ok(
        Method::PATCH,
        &format!("/api/members/{ana_id}/role"),
        Some(&maya_token),
        Some(json!({"role": "admin"})),
    )
    .await;
    f.save(
        "gateway-member_role_updated",
        a.any("member_role_updated").await,
    );
    api.ok(
        Method::PUT,
        &format!("/api/servers/{server_id}/members/{ana_id}/nickname"),
        Some(&maya_token),
        Some(json!({"nickname": "Ana B."})),
    )
    .await;
    f.save(
        "gateway-member_nickname_updated",
        b.next("member_nickname_updated", |e| e["userId"] == ana_id)
            .await,
    );
    api.ok(
        Method::PATCH,
        &format!("/api/servers/{server_id}"),
        Some(&maya_token),
        Some(json!({"name": "Flux crew"})),
    )
    .await;
    f.save("gateway-server_updated", b.any("server_updated").await);

    // Channels.
    let lounge = create(json!({"name": "lounge", "type": "text"})).await;
    let lounge = text(&lounge["id"]).to_string();
    f.save(
        "gateway-room_created",
        b.next("room_created", |e| e["channel"]["id"] == lounge)
            .await,
    );
    let lounge_path = format!("{channels_path}/{lounge}");
    api.ok(
        Method::PATCH,
        &lounge_path,
        Some(&maya_token),
        Some(json!({"name": "lounge-2"})),
    )
    .await;
    f.save(
        "gateway-channel_update",
        b.next("channel_update", |e| e["channelId"] == lounge).await,
    );
    api.ok(Method::DELETE, &lounge_path, Some(&maya_token), None)
        .await;
    f.save(
        "gateway-room_deleted",
        b.next("room_deleted", |e| e["channelId"] == lounge).await,
    );

    // Reading: tim reads up to the first message; then maya mentions him.
    b.send(json!({"type": "ack", "channelId": general, "messageId": first_id}))
        .await;
    f.save("gateway-read_state", b.any("read_state").await);
    a.send(say("@tim the build is green")).await;
    b.next("message", |e| {
        e["message"]["content"] == "@tim the build is green"
    })
    .await;

    // History, catching up, one message, and sending over REST.
    let messages_path = format!("/api/channels/{general}/messages");
    f.save("rest-messages", api.get(&messages_path, &tim_token).await);
    let after = text(&first["message"]["createdAt"]).to_string();
    let (_, caught_up) = api
        .call(
            Method::GET,
            &format!("{messages_path}?after={}", after.replace('+', "%2B")),
            Some(&tim_token),
            None,
        )
        .await;
    f.save("rest-messages-after", caught_up);
    f.save(
        "rest-message",
        api.get(&format!("/api/messages/{first_id}"), &tim_token)
            .await,
    );
    let reply = json!({"content": "On my way", "nonce": "reply-1"});
    let (status, sent) = api
        .call(Method::POST, &messages_path, Some(&tim_token), Some(reply))
        .await;
    assert_eq!(status, 201);
    f.save("rest-send-message", sent);
    let (status, missing) = api
        .call(
            Method::GET,
            "/api/messages/no-such-message",
            Some(&tim_token),
            None,
        )
        .await;
    assert_eq!(status, 404);
    f.save("rest-error", missing);

    // A DM.
    let dm = api
        .ok(
            Method::POST,
            "/api/dms",
            Some(&maya_token),
            Some(json!({"userId": tim_id})),
        )
        .await;
    let dm = text(&dm["id"]).to_string();
    f.save("rest-dms", api.get("/api/dms", &tim_token).await);
    let dm_message = |id: String| json!({"type": "send_dm", "dmChannelId": dm, "ciphertext": "c2VhbGVkIGZvciB0aW0=", "mlsEpoch": 1, "id": id});
    a.send(dm_message(uuid::Uuid::new_v4().to_string())).await;
    f.save("gateway-dm_message", b.any("dm_message").await);
    f.save(
        "rest-dm-messages",
        api.get(&format!("/api/dms/{dm}/messages"), &tim_token)
            .await,
    );
    f.save(
        "rest-read-states",
        api.get("/api/me/read-states", &tim_token).await,
    );

    // Notification settings, saved on tim's phone (another session): his desktop hears.
    let phone_token = text(&api.sign_up("tim").await["token"]).to_string();
    let settings_path = "/api/me/notification-settings";
    f.save(
        "rest-notification-settings-default",
        api.get(settings_path, &phone_token).await,
    );
    let settings = json!({
        "defaultChannelSetting": "only_mentions",
        "channelSettings": {builds.clone(): "all", general.clone(): "default"},
        "categorySettings": {projects.clone(): "none"},
        "mutedChannels": {builds.clone(): 4_102_444_800_000_i64},
        "mutedCategories": {projects.clone(): -1},
        "mutedMentionChannels": {general.clone(): false},
        "mutedMentionCategories": {},
    });
    api.ok(
        Method::PUT,
        settings_path,
        Some(&phone_token),
        Some(settings),
    )
    .await;
    f.save(
        "gateway-notification_settings",
        b.any("notification_settings").await,
    );
    f.save(
        "rest-notification-settings",
        api.get(settings_path, &phone_token).await,
    );

    // A call: maya, then tim, in the room, with the call's MLS messages (opaque to the server).
    f.save(
        "rest-voice-token",
        api.ok(
            Method::POST,
            "/api/voice/token",
            Some(&maya_token),
            Some(json!({"channelId": room})),
        )
        .await,
    );
    let voice = |action: &str| json!({"type": "voice_state_update", "channelId": room, "action": action, "e2ee": 1});
    a.send(voice("join")).await;
    f.save(
        "gateway-voice_state",
        b.next("voice_state", |e| e["channelId"] == room).await,
    );
    f.save(
        "gateway-voice_join_leave",
        b.next("voice_join_leave", |e| e["action"] == "join").await,
    );
    a.send(json!({"type": "e2ee_key_package", "channelId": room, "keyPackage": "a3AtbWF5YQ=="}))
        .await;
    f.save("gateway-e2ee_create", a.any("e2ee_create").await);
    b.send(voice("join")).await;
    b.send(json!({"type": "e2ee_key_package", "channelId": room, "keyPackage": "a3AtdGlt"}))
        .await;
    f.save("gateway-e2ee_proposals", a.any("e2ee_proposals").await);
    a.send(json!({"type": "e2ee_commit", "channelId": room, "epoch": 0, "commit": "Y29tbWl0LTE=", "welcome": "d2VsY29tZS0x"}))
        .await;
    f.save("gateway-e2ee_commit", a.any("e2ee_commit").await);
    f.save("gateway-e2ee_welcome", b.any("e2ee_welcome").await);
    for g in [&mut a, &mut b] {
        g.send(json!({"type": "e2ee_ready", "channelId": room, "epoch": 1}))
            .await;
    }
    f.save("gateway-e2ee_execute", a.any("e2ee_execute").await);

    // Rooms: maya leaves and tim runs it; he locks it, maya knocks and is let in and invited; an
    // admin moves him out.
    a.send(voice("leave")).await;
    f.save(
        "gateway-voice_join_leave-leave",
        b.next("voice_join_leave", |e| e["action"] == "leave").await,
    );
    f.save(
        "gateway-room_creator_changed",
        b.any("room_creator_changed").await,
    );
    let room_path = format!("{channels_path}/{room}");
    api.ok(
        Method::PATCH,
        &room_path,
        Some(&tim_token),
        Some(json!({"isLocked": true})),
    )
    .await;
    f.save(
        "gateway-room_lock_toggled",
        a.any("room_lock_toggled").await,
    );
    a.send(json!({"type": "room_knock", "channelId": room}))
        .await;
    f.save("gateway-room_knock", b.any("room_knock").await);
    let rooms_path = format!("/api/servers/{server_id}/rooms/{room}");
    let maya_body = json!({"userId": maya_id});
    api.ok(
        Method::POST,
        &format!("{rooms_path}/accept-knock"),
        Some(&tim_token),
        Some(maya_body.clone()),
    )
    .await;
    f.save(
        "gateway-room_knock_accepted",
        a.any("room_knock_accepted").await,
    );
    api.ok(
        Method::POST,
        &format!("{rooms_path}/invite"),
        Some(&tim_token),
        Some(maya_body),
    )
    .await;
    f.save("gateway-room_invite", a.any("room_invite").await);
    let stage = create(json!({"name": "stage", "type": "voice"})).await;
    let move_body = json!({"userId": tim_id, "targetChannelId": stage["id"]});
    api.ok(
        Method::POST,
        &format!("{rooms_path}/move"),
        Some(&maya_token),
        Some(move_body),
    )
    .await;
    f.save("gateway-room_force_move", b.any("room_force_move").await);

    // Push: tim's phone registers, and his desktop closes; then a mention and a DM reach the phone.
    api.ok(
        Method::PUT,
        &format!("/api/push/devices/{}", apns::ok_device()),
        Some(&phone_token),
        Some(json!({"environment": "sandbox"})),
    )
    .await;
    drop(b);
    a.next("presence", |e| {
        e["userId"] == tim_id && e["status"] == "offline"
    })
    .await;
    a.send(say("@tim lunch?")).await;
    f.save("push-message", mock.wait_for(1).await[0].body.clone());
    a.send(dm_message(uuid::Uuid::new_v4().to_string())).await;
    f.save("push-dm", mock.wait_for(2).await[1].body.clone());

    // Last, someone leaves the community.
    api.ok(
        Method::DELETE,
        &format!("/api/servers/{server_id}/members/me"),
        Some(&ana_token),
        None,
    )
    .await;
    f.save("gateway-member_left", a.any("member_left").await);

    // The kinds of message the chat features added (last, so what comes before keeps its ids and
    // times): a poll and its votes, a forward, a pin, and a thread with a message in it.
    a.send(json!({"type": "send_message", "channelId": general, "content": "Lunch?",
                  "poll": {"question": "Lunch?", "answers": ["Tacos", "Ramen"], "durationHours": 4}}))
        .await;
    let poll = a
        .next("message", |e| e["message"]["poll"].is_object())
        .await;
    f.save("gateway-message-poll", poll.clone());
    a.send(json!({"type": "poll_vote", "messageId": poll["message"]["id"], "answers": [1]}))
        .await;
    f.save("gateway-poll_update", a.any("poll_update").await);
    f.save("gateway-poll_results", a.any("poll_results").await);
    a.send(json!({"type": "forward_message", "messageId": first_id, "channelId": builds}))
        .await;
    f.save(
        "gateway-message-forward",
        a.next("message", |e| e["message"]["forward"].is_object())
            .await,
    );
    a.send(json!({"type": "pin_message", "messageId": first_id}))
        .await;
    f.save("gateway-message_pin", a.any("message_pin").await);
    let thread = api
        .ok(
            Method::POST,
            &format!("/api/channels/{general}/threads"),
            Some(&maya_token),
            Some(json!({"messageId": first_id, "name": "First light"})),
        )
        .await;
    f.save("gateway-thread_created", a.any("thread_created").await);
    a.send(json!({"type": "send_message", "channelId": thread["id"], "content": "In the thread"}))
        .await;
    f.save("gateway-thread_update", a.any("thread_update").await);

    // The badge: tim reads general on his desktop's session, so his phone is told its new count;
    // then the phone asks for its count, as it does when it leaves the screen.
    let ack = json!({"messageId": poll["message"]["id"]});
    let (status, _) = api
        .call(
            Method::POST,
            &format!("/api/channels/{general}/ack"),
            Some(&tim_token),
            Some(ack),
        )
        .await;
    assert_eq!(status, 204);
    f.save("push-read", mock.wait_for(3).await[2].body.clone());
    f.save("rest-badge", api.get("/api/me/badge", &phone_token).await);
    std::fs::remove_file(key_path).unwrap();

    let origins = vec![(athion, "https://athion.example".to_string())];
    let normalizer = Normalizer::new(&f.0, origins);
    let fixtures =
        f.0.iter()
            .map(|(name, value)| (name.clone(), normalizer.value(value)))
            .collect();
    write_or_check(fixtures);
}

#[test]
fn ids_and_times_become_fixed_in_order() {
    let now = chrono::Utc::now();
    let fixtures = vec![(
        "x".to_string(),
        json!({
            "id": "6f1c2a3b-4e5d-4a1b-9c2d-0123456789ab",
            "url": "http://h/files/6f1c2a3b-4e5d-4a1b-9c2d-0123456789ab/a.png",
            "other": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "later": (now + chrono::Duration::milliseconds(5)).to_rfc3339(),
            "earlier": now.to_rfc3339(),
            "given": "2030-01-01T00:00:00Z",
            "token": "eyJa.eyJb.c",
            "keyed": {"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee": 1},
            "plain": "hello",
        }),
    )];
    let n = Normalizer::new(&fixtures, vec![("http://h".into(), "https://fixed".into())]);
    let out = n.value(&fixtures[0].1);
    assert_eq!(out["id"], "00000000-0000-4000-8000-000000000001");
    assert_eq!(
        out["url"],
        "https://fixed/files/00000000-0000-4000-8000-000000000001/a.png"
    );
    assert_eq!(out["other"], "00000000-0000-4000-8000-000000000002");
    assert_eq!(
        out["keyed"],
        json!({"00000000-0000-4000-8000-000000000002": 1})
    );
    assert_eq!(out["earlier"], "2026-12-07T12:00:01.000000+00:00");
    assert_eq!(out["later"], "2026-12-07T12:00:02.000000+00:00");
    assert_eq!(out["given"], "2030-01-01T00:00:00Z");
    assert!(out["token"].as_str().unwrap().ends_with(".fixture"));
    assert_eq!(out["plain"], "hello");
}
