//! Push to the iPhone app (crate::push): devices registered per session, the provider token, the
//! payload (ids only), who is pushed, the badge and how reading anywhere reaches it, and pushes
//! through a stand-in for Apple's service.

mod common;

use common::apns::{self, MockApns};
use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect};
use flux_server::notification_settings::NotificationSettings;
use flux_server::push::jwt::ProviderToken;
use flux_server::push::rules::{
    wants_channel_message, wants_dm, wants_thread_message, Candidate, ChannelMessage,
};
use flux_server::push::{self as push, Kind, Read};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::{Duration, Instant};

async fn put_device(base: &str, token: &str, device: &str, body: Value) -> u16 {
    reqwest::Client::new()
        .put(format!("{base}/api/push/devices/{device}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

async fn delete_device(base: &str, token: &str, device: &str) -> u16 {
    reqwest::Client::new()
        .delete(format!("{base}/api/push/devices/{device}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

/// The device's owner, session token and environment, if it is registered.
async fn device_row(pool: &SqlitePool, device: &str) -> Option<(String, String, String)> {
    sqlx::query_as(
        r#"SELECT p.user_id, s.token, p.environment FROM push_devices p
           JOIN "session" s ON s.id = p.session_id WHERE p.token = ?"#,
    )
    .bind(device)
    .fetch_optional(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_device_is_registered_to_the_session_that_puts_it() {
    let (base, pool) = start_server_with(common::test_config()).await;
    let (alice, alice_token) = common::create_test_user(&pool, "alice").await;
    let (bob, bob_token) = common::create_test_user(&pool, "bob").await;
    let device = apns::ok_device();

    let sandbox = json!({"environment": "sandbox"});
    assert_eq!(
        put_device(&base, &bob_token, &device, sandbox.clone()).await,
        204
    );
    assert_eq!(
        device_row(&pool, &device).await,
        Some((bob.clone(), bob_token.clone(), "sandbox".into()))
    );
    let production = json!({"environment": "production"});
    assert_eq!(
        put_device(&base, &bob_token, &device, production).await,
        204
    );
    assert_eq!(device_row(&pool, &device).await.unwrap().2, "production");

    // The same phone signed in as someone else: it moves to that session.
    assert_eq!(
        put_device(&base, &alice_token, &device, sandbox.clone()).await,
        204
    );
    assert_eq!(
        device_row(&pool, &device).await,
        Some((alice.clone(), alice_token.clone(), "sandbox".into()))
    );

    // Only the device's own person removes it.
    assert_eq!(delete_device(&base, &bob_token, &device).await, 204);
    assert!(device_row(&pool, &device).await.is_some());
    assert_eq!(delete_device(&base, &alice_token, &device).await, 204);
    assert!(device_row(&pool, &device).await.is_none());

    // Tokens are hex, kept in lowercase.
    let upper = "AB".repeat(32);
    assert_eq!(
        put_device(&base, &bob_token, &upper, sandbox.clone()).await,
        204
    );
    assert!(device_row(&pool, &"ab".repeat(32)).await.is_some());
}

#[tokio::test]
async fn devices_and_environments_that_arent_are_refused() {
    let (base, pool) = start_server_with(common::test_config()).await;
    let (_, token) = common::create_test_user(&pool, "bob").await;
    let sandbox = json!({"environment": "sandbox"});
    for device in ["a".repeat(63), "a".repeat(201), "zz".repeat(32)] {
        assert_eq!(
            put_device(&base, &token, &device, sandbox.clone()).await,
            400,
            "{device}"
        );
        assert_eq!(delete_device(&base, &token, &device).await, 400, "{device}");
    }
    let device = apns::ok_device();
    assert_eq!(
        put_device(&base, &token, &"a".repeat(200), sandbox.clone()).await,
        204
    );
    for body in [
        json!({"environment": "staging"}),
        json!({}),
        json!("sandbox"),
    ] {
        assert_eq!(
            put_device(&base, &token, &device, body.clone()).await,
            400,
            "{body}"
        );
    }
    assert_eq!(put_device(&base, "nobody", &device, sandbox).await, 401);
}

#[tokio::test]
async fn signing_out_or_an_ended_session_takes_the_device_with_it() {
    let (base, pool) = start_server_with(common::test_config()).await;
    let (_, bob_token) = common::create_test_user(&pool, "bob").await;
    let (_, carol_token) = common::create_test_user(&pool, "carol").await;
    let sandbox = json!({"environment": "sandbox"});
    assert_eq!(
        put_device(&base, &bob_token, &apns::ok_device(), sandbox.clone()).await,
        204
    );
    assert_eq!(
        put_device(&base, &carol_token, &apns::bad_device(), sandbox).await,
        204
    );

    let signed_out = reqwest::Client::new()
        .post(format!("{base}/api/auth/sign-out"))
        .bearer_auth(&bob_token)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_out.status(), 200);
    assert!(device_row(&pool, &apns::ok_device()).await.is_none());

    sqlx::query(r#"UPDATE "session" SET expiresAt = ? WHERE token = ?"#)
        .bind((chrono::Utc::now() - chrono::Duration::minutes(1)).to_rfc3339())
        .bind(&carol_token)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        flux_server::auth::prune_expired_sessions(&pool)
            .await
            .unwrap(),
        1
    );
    assert!(device_row(&pool, &apns::bad_device()).await.is_none());
}

#[tokio::test]
async fn the_provider_token_is_an_es256_jwt_of_the_teams_key_used_for_50_minutes() {
    let (key_path, public) = apns::key_file();
    let pem = std::fs::read_to_string(&key_path).unwrap();
    let token = ProviderToken::from_pem(&pem, apns::KEY_ID, apns::TEAM_ID).unwrap();

    let start = Instant::now();
    let first = token.at(start, 1_700_000_000);
    assert_eq!(
        apns::verify_provider_token(&first, &public),
        json!({"iss": apns::TEAM_ID, "iat": 1_700_000_000})
    );
    // The same one for 50 minutes, then a new one.
    assert_eq!(
        token.at(start + Duration::from_secs(49 * 60), 1_700_002_940),
        first
    );
    let renewed = token.at(start + Duration::from_secs(51 * 60), 1_700_003_060);
    assert_ne!(renewed, first);
    assert_eq!(
        apns::verify_provider_token(&renewed, &public)["iat"],
        1_700_003_060
    );
    // Apple saying it expired drops it.
    token.forget();
    let again = token.at(start + Duration::from_secs(52 * 60), 1_700_003_120);
    assert_eq!(
        apns::verify_provider_token(&again, &public)["iat"],
        1_700_003_120
    );

    assert!(ProviderToken::from_pem("not a key", apns::KEY_ID, apns::TEAM_ID).is_err());
    std::fs::remove_file(key_path).unwrap();
}

#[test]
fn the_payload_carries_ids_and_never_text() {
    assert_eq!(
        push::payload(Kind::Message, "c1", "m1", 3),
        json!({"aps": {"alert": {"body": "New message"}, "sound": "default",
                       "mutable-content": 1, "thread-id": "c1", "category": "message", "badge": 3},
               "flux": {"kind": "message", "channelId": "c1", "messageId": "m1"}})
    );
    assert_eq!(
        push::payload(Kind::Dm, "d1", "m2", 0),
        json!({"aps": {"alert": {"body": "New message"}, "sound": "default",
                       "mutable-content": 1, "thread-id": "d1", "category": "dm", "badge": 0},
               "flux": {"kind": "dm", "channelId": "d1", "messageId": "m2"}})
    );
    // A badge update shows nothing; after a read it wakes the app with what was read.
    let read = Read {
        channel_id: "c1".into(),
        last_read_at: "2026-12-07T12:00:00+00:00".into(),
    };
    assert_eq!(
        push::badge_payload(2, Some(&read)),
        json!({"aps": {"badge": 2, "content-available": 1},
               "flux": {"kind": "read", "channelId": "c1", "lastReadAt": "2026-12-07T12:00:00+00:00"}})
    );
    assert_eq!(
        push::badge_payload(0, None),
        json!({"aps": {"badge": 0}, "flux": {"kind": "badge"}})
    );
}

#[test]
fn pushes_go_to_apples_host_for_the_apps_environment() {
    assert_eq!(
        push::origin("production", None),
        "https://api.push.apple.com"
    );
    assert_eq!(
        push::origin("sandbox", None),
        "https://api.sandbox.push.apple.com"
    );
    assert_eq!(
        push::origin("production", Some("http://127.0.0.1:9")),
        "http://127.0.0.1:9"
    );
}

fn settings(json: Value) -> NotificationSettings {
    let mut document = serde_json::to_value(NotificationSettings::default()).unwrap();
    for (key, value) in json.as_object().unwrap() {
        document[key] = value.clone();
    }
    serde_json::from_value(document).unwrap()
}

#[test]
fn who_is_pushed_for_a_channel_message() {
    let now = 1_000_000;
    let away = |json: Value| Candidate {
        username: "bob".into(),
        status: "online".into(),
        connected: false,
        settings: settings(json),
    };
    let at = |content: &'static str, category: Option<&'static str>| ChannelMessage {
        channel_id: "ch",
        category_id: category,
        content,
    };
    let cases: Vec<(&str, Candidate, ChannelMessage, bool)> = vec![
        (
            "mentions by default: a plain message",
            away(json!({})),
            at("hello", None),
            false,
        ),
        (
            "mentions by default: @bob",
            away(json!({})),
            at("hi @bob", None),
            true,
        ),
        (
            "mentions by default: any case",
            away(json!({})),
            at("hi @BOB", None),
            true,
        ),
        (
            "mentions by default: @everyone",
            away(json!({})),
            at("@everyone up", None),
            true,
        ),
        (
            "mentions by default: @here",
            away(json!({})),
            at("@here?", None),
            true,
        ),
        (
            "not glued to a word",
            away(json!({})),
            at("mail x@bob.com", None),
            false,
        ),
        ("someone else", away(json!({})), at("@bobby", None), false),
        (
            "default all",
            away(json!({"defaultChannelSetting": "all"})),
            at("hello", None),
            true,
        ),
        (
            "default none",
            away(json!({"defaultChannelSetting": "none"})),
            at("@bob", None),
            false,
        ),
        (
            "the channel's own level",
            away(json!({"channelSettings": {"ch": "all"}})),
            at("hello", None),
            true,
        ),
        (
            "the channel's none over a mention",
            away(json!({"channelSettings": {"ch": "none"}})),
            at("@bob", None),
            false,
        ),
        (
            "the category's level",
            away(json!({"categorySettings": {"cat": "all"}})),
            at("hello", Some("cat")),
            true,
        ),
        (
            "a channel on default takes its category's",
            away(
                json!({"channelSettings": {"ch": "default"}, "categorySettings": {"cat": "none"}}),
            ),
            at("@bob", Some("cat")),
            false,
        ),
        (
            "the channel's own over its category's",
            away(
                json!({"channelSettings": {"ch": "only_mentions"}, "categorySettings": {"cat": "all"}}),
            ),
            at("hello", Some("cat")),
            false,
        ),
        (
            "another category's level",
            away(json!({"categorySettings": {"other": "all"}})),
            at("hello", Some("cat")),
            false,
        ),
        (
            "a muted channel",
            away(json!({"mutedChannels": {"ch": -1}})),
            at("@bob", None),
            false,
        ),
        (
            "a channel muted until later",
            away(json!({"mutedChannels": {"ch": now + 1}})),
            at("@bob", None),
            false,
        ),
        (
            "a mute that ended",
            away(json!({"mutedChannels": {"ch": now - 1}})),
            at("@bob", None),
            true,
        ),
        (
            "a muted category",
            away(json!({"mutedCategories": {"cat": -1}})),
            at("@bob", Some("cat")),
            false,
        ),
        (
            "a muted channel on level all",
            away(json!({"defaultChannelSetting": "all", "mutedChannels": {"ch": -1}})),
            at("hello", None),
            false,
        ),
        (
            "mentions muted in the channel",
            away(json!({"mutedMentionChannels": {"ch": true}})),
            at("@bob", None),
            false,
        ),
        (
            "mentions muted in the category",
            away(json!({"mutedMentionCategories": {"cat": true}})),
            at("@everyone", Some("cat")),
            false,
        ),
        (
            "mentions muted, level all",
            away(json!({"defaultChannelSetting": "all", "mutedMentionChannels": {"ch": true}})),
            at("@bob", None),
            true,
        ),
        (
            "mention mute off",
            away(json!({"mutedMentionChannels": {"ch": false}})),
            at("@bob", None),
            true,
        ),
        (
            "connected",
            Candidate {
                connected: true,
                ..away(json!({"defaultChannelSetting": "all"}))
            },
            at("@bob", None),
            false,
        ),
        (
            "do not disturb",
            Candidate {
                status: "dnd".into(),
                ..away(json!({"defaultChannelSetting": "all"}))
            },
            at("@bob", None),
            false,
        ),
        (
            "idle",
            Candidate {
                status: "idle".into(),
                ..away(json!({}))
            },
            at("@bob", None),
            true,
        ),
        (
            "connected but idle: a desktop left open",
            Candidate {
                status: "idle".into(),
                connected: true,
                ..away(json!({}))
            },
            at("@bob", None),
            true,
        ),
        (
            "connected but idle, not mentioned",
            Candidate {
                status: "idle".into(),
                connected: true,
                ..away(json!({}))
            },
            at("hello", None),
            false,
        ),
        (
            "connected and invisible",
            Candidate {
                status: "invisible".into(),
                connected: true,
                ..away(json!({}))
            },
            at("@bob", None),
            false,
        ),
        (
            "invisible",
            Candidate {
                status: "invisible".into(),
                ..away(json!({}))
            },
            at("@bob", None),
            true,
        ),
    ];
    for (case, candidate, message, wanted) in cases {
        assert_eq!(
            wants_channel_message(&candidate, &message, now),
            wanted,
            "{case}"
        );
    }
}

#[test]
fn a_dm_pushes_to_the_other_person_unless_on_do_not_disturb() {
    let candidate = |status: &str, connected: bool| Candidate {
        username: "bob".into(),
        status: status.into(),
        connected,
        // A DM counts whatever the levels.
        settings: settings(json!({"defaultChannelSetting": "none"})),
    };
    assert!(wants_dm(&candidate("online", false)));
    assert!(wants_dm(&candidate("idle", false)));
    assert!(!wants_dm(&candidate("dnd", false)));
    assert!(!wants_dm(&candidate("online", true)));
    // A desktop left open and idle doesn't hold the phone's back.
    assert!(wants_dm(&candidate("idle", true)));
    assert!(!wants_dm(&candidate("dnd", true)));
}

/// A thread's message, by its channel's settings, as the desktop's `shouldNotifyThread`: every
/// message of a thread you follow, else a mention of you.
#[test]
fn who_is_pushed_for_a_message_in_a_thread() {
    let now = 1_000_000;
    let away = |json: Value| Candidate {
        username: "bob".into(),
        status: "online".into(),
        connected: false,
        settings: settings(json),
    };
    // `ch` is the thread's channel, `cat` that channel's category.
    let at = |content: &'static str| ChannelMessage {
        channel_id: "ch",
        category_id: Some("cat"),
        content,
    };
    let cases: Vec<(&str, Candidate, bool, ChannelMessage, bool)> = vec![
        (
            "followed, any message",
            away(json!({})),
            true,
            at("hello"),
            true,
        ),
        (
            "not followed, plain",
            away(json!({})),
            false,
            at("hello"),
            false,
        ),
        (
            "not followed, @bob",
            away(json!({})),
            false,
            at("hi @bob"),
            true,
        ),
        (
            "not followed, @everyone",
            away(json!({})),
            false,
            at("@everyone"),
            true,
        ),
        (
            "followed, channel at none",
            away(json!({"channelSettings": {"ch": "none"}})),
            true,
            at("hello"),
            false,
        ),
        (
            "followed, category at none",
            away(json!({"categorySettings": {"cat": "none"}})),
            true,
            at("@bob"),
            false,
        ),
        (
            "followed, channel at all",
            away(json!({"channelSettings": {"ch": "all"}})),
            true,
            at("hello"),
            true,
        ),
        (
            "channel muted",
            away(json!({"mutedChannels": {"ch": -1}})),
            true,
            at("@bob"),
            false,
        ),
        (
            "category muted",
            away(json!({"mutedCategories": {"cat": now + 1}})),
            true,
            at("@bob"),
            false,
        ),
        (
            "mentions muted, not followed",
            away(json!({"mutedMentionChannels": {"ch": true}})),
            false,
            at("@bob"),
            false,
        ),
        (
            "mentions muted, followed",
            away(json!({"mutedMentionChannels": {"ch": true}})),
            true,
            at("@bob"),
            true,
        ),
        (
            "connected",
            Candidate {
                connected: true,
                ..away(json!({}))
            },
            true,
            at("@bob"),
            false,
        ),
        (
            "do not disturb",
            Candidate {
                status: "dnd".into(),
                ..away(json!({}))
            },
            true,
            at("@bob"),
            false,
        ),
        (
            "connected but idle",
            Candidate {
                status: "idle".into(),
                connected: true,
                ..away(json!({}))
            },
            true,
            at("hello"),
            true,
        ),
    ];
    for (case, candidate, following, message, wanted) in cases {
        assert_eq!(
            wants_thread_message(&candidate, following, &message, now),
            wanted,
            "{case}"
        );
    }
}

/// alice sends; bob is away with a phone; dave has a phone but is connected; erin has a phone but
/// is on Do Not Disturb; frank has no phone.
struct Room {
    base: String,
    pool: SqlitePool,
    mock: MockApns,
    key: p256::ecdsa::VerifyingKey,
    channel: String,
    alice: (String, String),
    bob: (String, String),
    _dave_connected: common::ws_helpers::WsStream,
}

impl Room {
    async fn new() -> Self {
        let mock = MockApns::start().await;
        let (key_path, key) = apns::key_file();
        let (base, pool) = start_server_with(apns::config(&mock, &key_path)).await;
        let alice = common::create_test_user(&pool, "alice").await;
        let bob = common::create_test_user(&pool, "bob").await;
        let dave = common::create_test_user(&pool, "dave").await;
        let erin = common::create_test_user(&pool, "erin").await;
        let frank = common::create_test_user(&pool, "frank").await;
        let server = common::create_test_server(&pool, &alice.0, "S").await;
        for member in [&bob, &dave, &erin, &frank] {
            common::add_member(&pool, &member.0, &server, "member").await;
        }
        let channel = common::create_text_channel(&pool, &server, "chat").await;
        let sandbox = json!({"environment": "sandbox"});
        assert_eq!(
            put_device(&base, &bob.1, &apns::ok_device(), sandbox.clone()).await,
            204
        );
        assert_eq!(
            put_device(&base, &dave.1, &"ab".repeat(32), sandbox.clone()).await,
            204
        );
        assert_eq!(
            put_device(&base, &erin.1, &"ac".repeat(32), sandbox).await,
            204
        );
        sqlx::query(r#"UPDATE "user" SET status = 'dnd' WHERE id = ?"#)
            .bind(&erin.0)
            .execute(&pool)
            .await
            .unwrap();
        let mut dave_ws = ws_connect(&base, &dave.1).await;
        drain_messages(&mut dave_ws).await;
        let room = Self {
            base,
            pool,
            mock,
            key,
            channel,
            alice,
            bob,
            _dave_connected: dave_ws,
        };
        // The phone reads its read state as it starts, so its badge counts from then, and asks
        // for its badge as it leaves the screen.
        room.get(&room.bob.1, "/api/me/read-states").await;
        assert_eq!(room.get(&room.bob.1, "/api/me/badge").await, json!({"badge": 0}));
        room
    }

    /// `token`'s person reads the channel up to the message, over REST; when it was sent.
    async fn read(&self, token: &str, channel: &str, message: &str) -> String {
        let acked = reqwest::Client::new()
            .post(format!("{}/api/channels/{channel}/ack", self.base))
            .bearer_auth(token)
            .json(&json!({"messageId": message}))
            .send()
            .await
            .unwrap();
        assert_eq!(acked.status(), 204);
        sqlx::query_scalar("SELECT created_at FROM messages WHERE id = ?")
            .bind(message)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn get(&self, token: &str, path: &str) -> Value {
        reqwest::Client::new()
            .get(format!("{}{path}", self.base))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    /// alice sends `content` over REST; the message's id.
    async fn say(&self, content: &str) -> String {
        let res = reqwest::Client::new()
            .post(format!(
                "{}/api/channels/{}/messages",
                self.base, self.channel
            ))
            .bearer_auth(&self.alice.1)
            .json(&json!({"content": content}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
        res.json::<Value>().await.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn bob_settings(&self, document: Value) {
        let res = reqwest::Client::new()
            .put(format!("{}/api/me/notification-settings", self.base))
            .bearer_auth(&self.bob.1)
            .json(&serde_json::to_value(settings(document)).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 204);
    }
}

#[tokio::test]
async fn a_mention_is_pushed_to_the_person_away_with_ids_only() {
    let room = Room::new().await;

    room.say("hello all").await;
    room.mock.settled_at(0).await;

    let mentioned = room.say("hi @bob, the build is green").await;
    let pushes = room.mock.wait_for(1).await;
    let push = &pushes[0];
    assert_eq!(push.version, axum::http::Version::HTTP_2);
    assert_eq!(push.device, apns::ok_device());
    let header = |name: &str| push.headers[name].to_str().unwrap().to_string();
    assert_eq!(header("apns-push-type"), "alert");
    assert_eq!(header("apns-priority"), "10");
    assert_eq!(header("apns-topic"), "me.athion.flux");
    let authorization = header("authorization");
    let jwt = authorization
        .strip_prefix("Bearer ")
        .expect("a bearer token");
    let claims = apns::verify_provider_token(jwt, &room.key);
    assert_eq!(claims["iss"], apns::TEAM_ID);
    assert!(claims["iat"].as_u64().unwrap() > 1_700_000_000);
    assert_eq!(
        push.body,
        push::payload(Kind::Message, &room.channel, &mentioned, 1)
    );
    assert!(!push.raw.contains("build"), "no text: {}", push.raw);

    // @everyone too; still only bob: dave is connected, erin on Do Not Disturb, frank has no phone.
    room.say("@everyone lunch").await;
    let pushes = room.mock.wait_for(2).await;
    assert_eq!(pushes[1].device, apns::ok_device());
    assert_eq!(pushes[1].body["aps"]["badge"], 2);
    room.mock.settled_at(2).await;

    // Reading the channel on any device clears the badge, and the phone is told.
    let read = room.say("@bob one more").await;
    room.mock.wait_for(3).await;
    let last_read_at = room.read(&room.bob.1, &room.channel, &read).await;
    let cleared = Read {
        channel_id: room.channel.clone(),
        last_read_at,
    };
    assert_eq!(
        room.mock.wait_for(4).await[3].body,
        push::badge_payload(0, Some(&cleared))
    );
    room.say("@bob after reading").await;
    assert_eq!(room.mock.wait_for(5).await[4].body["aps"]["badge"], 1);
}

#[tokio::test]
async fn reading_anywhere_takes_the_badge_to_every_phone_once() {
    let room = Room::new().await;
    // bob's second phone, signed in on its own.
    let second = flux_server::auth::create_session(&room.pool, &room.bob.0)
        .await
        .unwrap();
    let other_phone = "af".repeat(32);
    let sandbox = json!({"environment": "sandbox"});
    assert_eq!(
        put_device(&room.base, &second, &other_phone, sandbox).await,
        204
    );

    room.say("@bob first").await;
    room.mock.wait_for(2).await;
    let latest = room.say("@bob second").await;
    let pushes = room.mock.wait_for(4).await;
    let badges = |device: &str| -> Vec<Value> {
        pushes
            .iter()
            .filter(|p| p.device == device)
            .map(|p| p.body["aps"]["badge"].clone())
            .collect()
    };
    assert_eq!(badges(&apns::ok_device()), [json!(1), json!(2)]);
    assert_eq!(badges(&other_phone), [json!(1), json!(2)]);

    // Read on the desktop, over the gateway: both phones get the cleared badge, as an update
    // with nothing to show, which wakes the app to take back what it covered.
    let mut desktop = ws_connect(&room.base, &room.bob.1).await;
    drain_messages(&mut desktop).await;
    send_json(
        &mut desktop,
        &json!({"type": "ack", "channelId": room.channel, "messageId": latest}),
    )
    .await;
    let pushes = room.mock.wait_for(6).await;
    let last_read_at: String = sqlx::query_scalar("SELECT created_at FROM messages WHERE id = ?")
        .bind(&latest)
        .fetch_one(&room.pool)
        .await
        .unwrap();
    let read = Read {
        channel_id: room.channel.clone(),
        last_read_at,
    };
    let mut cleared: Vec<&str> = pushes[4..].iter().map(|p| p.device.as_str()).collect();
    cleared.sort();
    assert_eq!(cleared, [apns::ok_device().as_str(), other_phone.as_str()]);
    for push in &pushes[4..] {
        assert_eq!(push.body, push::badge_payload(0, Some(&read)));
        assert_eq!(push.body["aps"].get("alert"), None);
        assert_eq!(push.headers["apns-push-type"], "alert");
    }

    // Reading what doesn't change the count sends nothing: the same message again, then a
    // message that mentions nobody.
    room.read(&room.bob.1, &room.channel, &latest).await;
    let plain = room.say("hello").await;
    room.read(&second, &room.channel, &plain).await;
    room.mock.settled_at(6).await;
    assert_eq!(room.get(&second, "/api/me/badge").await, json!({"badge": 0}));
}

#[tokio::test]
async fn a_phone_that_asked_for_its_badge_is_pushed_only_a_change() {
    let room = Room::new().await;
    // A muted channel's mentions aren't pushed, but they count.
    let muted = json!({"mutedChannels": {room.channel.clone(): -1}});
    room.bob_settings(muted.clone()).await;
    room.mock.settled_at(0).await;
    let first = room.say("@bob one").await;
    room.say("@bob two").await;
    room.mock.settled_at(0).await;
    // The phone leaves the screen and shows what it is told: 2.
    assert_eq!(room.get(&room.bob.1, "/api/me/badge").await, json!({"badge": 2}));
    // A settings change that leaves the count at 2 sends nothing.
    let mut louder = muted;
    louder["defaultChannelSetting"] = json!("all");
    room.bob_settings(louder).await;
    room.mock.settled_at(0).await;
    // Reading one of them is a change.
    room.read(&room.bob.1, &room.channel, &first).await;
    assert_eq!(room.mock.wait_for(1).await[0].body["aps"]["badge"], 1);
}

#[tokio::test]
async fn the_badge_counts_as_the_desktops_badges_do() {
    let room = Room::new().await;
    let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
        .bind(&room.channel)
        .fetch_one(&room.pool)
        .await
        .unwrap();
    let category = common::create_text_channel(&room.pool, &server_id, "projects").await;
    sqlx::query("UPDATE channels SET type = 'category' WHERE id = ?")
        .bind(&category)
        .execute(&room.pool)
        .await
        .unwrap();
    let builds = common::create_text_channel(&room.pool, &server_id, "builds").await;
    sqlx::query("UPDATE channels SET parent_id = ? WHERE id = ?")
        .bind(&category)
        .bind(&builds)
        .execute(&room.pool)
        .await
        .unwrap();
    let starter = room.say("thread here").await;
    let thread: Value = reqwest::Client::new()
        .post(format!(
            "{}/api/channels/{}/threads",
            room.base, room.channel
        ))
        .bearer_auth(&room.alice.1)
        .json(&json!({"messageId": starter}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let thread = thread["id"].as_str().unwrap().to_string();
    room.say("@bob in chat").await;
    room.say_in(&builds, "@everyone in builds").await;
    room.say_in(&thread, "@bob in the thread").await;
    let badge = || room.get(&room.bob.1, "/api/me/badge");
    assert_eq!(badge().await, json!({"badge": 3}));

    // A muted channel still counts its mentions; one whose mentions are muted doesn't, nor its
    // threads.
    let chat = room.channel.clone();
    room.bob_settings(json!({"mutedChannels": {chat.clone(): -1}}))
        .await;
    assert_eq!(badge().await, json!({"badge": 3}));
    room.bob_settings(json!({"mutedChannels": {chat.clone(): -1}, "mutedMentionChannels": {chat.clone(): true}}))
        .await;
    assert_eq!(badge().await, json!({"badge": 1}));
    // A category's mention mute covers its channels.
    room.bob_settings(json!({"mutedMentionCategories": {category.clone(): true}}))
        .await;
    assert_eq!(badge().await, json!({"badge": 2}));

    // Every unread DM message counts.
    let dm = reqwest::Client::new()
        .post(format!("{}/api/dms", room.base))
        .bearer_auth(&room.alice.1)
        .json(&json!({"userId": room.bob.0}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mut alice = ws_connect(&room.base, &room.alice.1).await;
    drain_messages(&mut alice).await;
    for _ in 0..2 {
        send_json(
            &mut alice,
            &json!({"type": "send_dm", "dmChannelId": dm, "ciphertext": "c2VhbGVk", "mlsEpoch": 1,
                    "id": uuid::Uuid::new_v4().to_string()}),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(badge().await, json!({"badge": 4}));
}

#[tokio::test]
async fn a_desktop_left_idle_lets_the_phone_be_pushed() {
    let room = Room::new().await;
    // bob's desktop is open: nothing reaches his phone while he is at it.
    let mut desktop = ws_connect(&room.base, &room.bob.1).await;
    drain_messages(&mut desktop).await;
    room.say("@bob at your desk?").await;
    room.mock.settled_at(0).await;
    // Ten minutes without input set him idle: the phone hears it.
    send_json(&mut desktop, &json!({"type": "update_status", "status": "idle"})).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mentioned = room.say("@bob still there?").await;
    let pushes = room.mock.wait_for(1).await;
    assert_eq!(pushes[0].device, apns::ok_device());
    assert_eq!(pushes[0].body["flux"]["messageId"], json!(mentioned));
    // Back at the desk.
    send_json(&mut desktop, &json!({"type": "update_status", "status": "online"})).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    room.say("@bob welcome back").await;
    room.mock.settled_at(1).await;
}

impl Room {
    /// alice sends `content` into `channel` over REST; the message's id.
    async fn say_in(&self, channel: &str, content: &str) -> String {
        let res = reqwest::Client::new()
            .post(format!("{}/api/channels/{channel}/messages", self.base))
            .bearer_auth(&self.alice.1)
            .json(&json!({"content": content}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
        res.json::<Value>().await.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }
}

#[tokio::test]
async fn a_thread_pushes_to_its_followers_and_to_those_mentioned_in_it() {
    let room = Room::new().await;
    let starter = room.say("plan for friday").await;
    let thread: Value = reqwest::Client::new()
        .post(format!(
            "{}/api/channels/{}/threads",
            room.base, room.channel
        ))
        .bearer_auth(&room.alice.1)
        .json(&json!({"messageId": starter}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let thread = thread["id"].as_str().unwrap().to_string();

    // Bob doesn't follow it: a plain message there isn't his to hear of; a mention is.
    room.say_in(&thread, "first thoughts").await;
    room.mock.settled_at(0).await;
    let mentioned = room.say_in(&thread, "@bob what do you think").await;
    let pushes = room.mock.wait_for(1).await;
    assert_eq!(pushes[0].body["aps"]["thread-id"], json!(thread));
    assert_eq!(
        pushes[0].body["flux"],
        json!({"kind": "message", "channelId": thread, "messageId": mentioned})
    );

    // Once he follows it, every message is.
    let followed = reqwest::Client::new()
        .put(format!("{}/api/threads/{thread}/follow", room.base))
        .bearer_auth(&room.bob.1)
        .send()
        .await
        .unwrap();
    assert!(followed.status().is_success());
    room.say_in(&thread, "plain again").await;
    room.mock.wait_for(2).await;
}

#[tokio::test]
async fn a_forward_is_pushed_as_a_message_and_pings_nobody() {
    let room = Room::new().await;
    let server_id: String = sqlx::query_scalar("SELECT server_id FROM channels WHERE id = ?")
        .bind(&room.channel)
        .fetch_one(&room.pool)
        .await
        .unwrap();
    let elsewhere = common::create_text_channel(&room.pool, &server_id, "elsewhere").await;
    let original = room.say_in(&elsewhere, "@bob see this").await;
    room.mock.wait_for(1).await;
    let mut alice = ws_connect(&room.base, &room.alice.1).await;
    drain_messages(&mut alice).await;
    let forward =
        json!({"type": "forward_message", "messageId": original, "channelId": room.channel});

    // Its mention was defused: at bob's default (mentions only) it isn't pushed.
    send_json(&mut alice, &forward).await;
    room.mock.settled_at(1).await;
    // At level all it is, as any message.
    room.bob_settings(json!({"defaultChannelSetting": "all"}))
        .await;
    send_json(&mut alice, &forward).await;
    let pushes = room.mock.wait_for(2).await;
    assert_eq!(pushes[1].body["flux"]["channelId"], json!(room.channel));
}

#[tokio::test]
async fn the_persons_settings_decide() {
    let room = Room::new().await;

    room.bob_settings(json!({"defaultChannelSetting": "all"}))
        .await;
    room.say("plain").await;
    room.mock.wait_for(1).await;

    // Each change is let settle first: a change sends the badge if it changed it, counted when
    // it is sent.
    room.bob_settings(json!({"mutedChannels": {room.channel.clone(): -1}}))
        .await;
    room.mock.settled_at(1).await;
    room.say("@bob muted").await;
    room.mock.settled_at(1).await;

    room.bob_settings(json!({"mutedMentionChannels": {room.channel.clone(): true}}))
        .await;
    room.mock.settled_at(1).await;
    room.say("@bob mentions muted").await;
    room.mock.settled_at(1).await;

    // Unmuting brings the two mentions back into the badge: the phone is told, with nothing to
    // show.
    room.bob_settings(json!({})).await;
    let pushes = room.mock.wait_for(2).await;
    assert_eq!(pushes[1].body, push::badge_payload(2, None));
    room.say("@bob back").await;
    assert_eq!(room.mock.wait_for(3).await[2].body["aps"]["badge"], 3);
}

#[tokio::test]
async fn a_dm_is_pushed_to_the_other_person() {
    let room = Room::new().await;
    let dm = reqwest::Client::new()
        .post(format!("{}/api/dms", room.base))
        .bearer_auth(&room.alice.1)
        .json(&json!({"userId": room.bob.0}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mut alice = ws_connect(&room.base, &room.alice.1).await;
    drain_messages(&mut alice).await;
    let id = uuid::Uuid::new_v4().to_string();
    send_json(
        &mut alice,
        &json!({"type": "send_dm", "dmChannelId": dm, "ciphertext": "c2VhbGVk", "mlsEpoch": 1, "id": id}),
    )
    .await;

    let pushes = room.mock.wait_for(1).await;
    assert_eq!(pushes[0].device, apns::ok_device());
    assert_eq!(pushes[0].body, push::payload(Kind::Dm, &dm, &id, 1));

    // Not on Do Not Disturb.
    sqlx::query(r#"UPDATE "user" SET status = 'dnd' WHERE id = ?"#)
        .bind(&room.bob.0)
        .execute(&room.pool)
        .await
        .unwrap();
    send_json(
        &mut alice,
        &json!({"type": "send_dm", "dmChannelId": dm, "ciphertext": "c2VhbGVk", "mlsEpoch": 1,
                "id": uuid::Uuid::new_v4().to_string()}),
    )
    .await;
    room.mock.settled_at(1).await;
}

#[tokio::test]
async fn devices_apple_says_are_gone_are_forgotten() {
    let room = Room::new().await;
    let sandbox = json!({"environment": "sandbox"});
    for device in [
        apns::gone_device(),
        apns::bad_device(),
        apns::other_app_device(),
        apns::failing_device(),
    ] {
        assert_eq!(
            put_device(&room.base, &room.bob.1, &device, sandbox.clone()).await,
            204
        );
    }
    room.say("@bob").await;
    let mut pushed: Vec<String> = room
        .mock
        .wait_for(5)
        .await
        .into_iter()
        .map(|p| p.device)
        .collect();
    pushed.sort();
    let mut wanted = vec![
        apns::ok_device(),
        apns::gone_device(),
        apns::bad_device(),
        apns::other_app_device(),
        apns::failing_device(),
    ];
    wanted.sort();
    assert_eq!(pushed, wanted);
    room.mock.settled_at(5).await;

    let mut kept: Vec<String> =
        sqlx::query_scalar("SELECT token FROM push_devices WHERE user_id = ?")
            .bind(&room.bob.0)
            .fetch_all(&room.pool)
            .await
            .unwrap();
    kept.sort();
    assert_eq!(kept, [apns::ok_device(), apns::failing_device()]);
}

#[tokio::test]
async fn a_device_on_an_ended_session_gets_nothing() {
    let room = Room::new().await;
    sqlx::query(r#"UPDATE "session" SET expiresAt = ? WHERE token = ?"#)
        .bind((chrono::Utc::now() - chrono::Duration::minutes(1)).to_rfc3339())
        .bind(&room.bob.1)
        .execute(&room.pool)
        .await
        .unwrap();
    room.say("@bob are you there").await;
    room.mock.settled_at(0).await;
}

#[tokio::test]
async fn push_is_off_without_the_key_settings() {
    assert!(!flux_server::push::Push::new(None).is_on());
    let unreadable = flux_server::config::ApnsConfig {
        key_path: "/nonexistent/AuthKey.p8".into(),
        key_id: apns::KEY_ID.into(),
        team_id: apns::TEAM_ID.into(),
        topic: "me.athion.flux".into(),
        origin: None,
    };
    assert!(!flux_server::push::Push::new(Some(&unreadable)).is_on());

    // A server without it sends as before.
    let (base, pool) = start_server_with(common::test_config()).await;
    let (alice, token) = common::create_test_user(&pool, "alice").await;
    let server = common::create_test_server(&pool, &alice, "S").await;
    let channel = common::create_text_channel(&pool, &server, "chat").await;
    let res = reqwest::Client::new()
        .post(format!("{base}/api/channels/{channel}/messages"))
        .bearer_auth(&token)
        .json(&json!({"content": "@everyone"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
}
