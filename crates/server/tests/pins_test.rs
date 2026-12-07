//! Pinned messages: admins pin and unpin over the gateway, up to 50 per channel; the channel
//! hears of it; members list the pins over REST. And the history parameter that jumping to a
//! message (from a pin) loads with.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// alice owns the server, bob is a member, carol belongs to another server of her own.
struct World {
    base: String,
    pool: SqlitePool,
    channel: String,
    alice: (String, String),
    bob: (String, String),
    carol: (String, String),
    /// carol's own server's text channel.
    elsewhere: String,
}

async fn world() -> World {
    let (base, pool) = start_server().await;
    let alice = common::create_test_user(&pool, "alice").await;
    let bob = common::create_test_user(&pool, "bob").await;
    let carol = common::create_test_user(&pool, "carol").await;
    let server_id = common::create_test_server(&pool, &alice.0, "Home").await;
    common::add_member(&pool, &bob.0, &server_id, "member").await;
    let channel = common::create_text_channel(&pool, &server_id, "chat").await;
    let other_server = common::create_test_server(&pool, &carol.0, "Elsewhere").await;
    let elsewhere = common::create_text_channel(&pool, &other_server, "theirs").await;
    World {
        base,
        pool,
        channel,
        alice,
        bob,
        carol,
        elsewhere,
    }
}

impl World {
    /// A connection subscribed to `channel` (refused silently if it can't read it).
    async fn join(&self, token: &str, channel: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        send_json(
            &mut ws,
            &json!({"type": "join_channel", "channelId": channel}),
        )
        .await;
        drain_messages(&mut ws).await;
        ws
    }

    /// GET `path` as the user with `token`: the status and the body.
    async fn get(&self, token: &str, path: &str) -> (u16, Value) {
        let res = reqwest::Client::new()
            .get(format!("{}/api{path}", self.base))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        let status = res.status().as_u16();
        (status, res.json().await.unwrap_or(Value::Null))
    }

    /// The channel's pins as `token` sees them: their ids, the latest pin first.
    async fn pins(&self, token: &str) -> Vec<String> {
        let (status, body) = self.get(token, &format!("/channels/{}/pins", self.channel)).await;
        assert_eq!(status, 200, "{body}");
        ids(&body)
    }
}

fn ids(list: &Value) -> Vec<String> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_string())
        .collect()
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|m| m["type"] == kind).collect()
}

/// A message in `channel` by `sender`, sent at `created_at`.
async fn message_at(
    pool: &SqlitePool,
    channel: &str,
    sender: &str,
    content: &str,
    created_at: &str,
) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(channel)
    .bind(sender)
    .bind(content)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn message(pool: &SqlitePool, channel: &str, sender: &str, content: &str) -> String {
    message_at(pool, channel, sender, content, &chrono::Utc::now().to_rfc3339()).await
}

async fn pin(ws: &mut WsStream, id: &str) -> Vec<Value> {
    send_json(ws, &json!({"type": "pin_message", "messageId": id})).await;
    drain_messages(ws).await
}

async fn unpin(ws: &mut WsStream, id: &str) -> Vec<Value> {
    send_json(ws, &json!({"type": "unpin_message", "messageId": id})).await;
    drain_messages(ws).await
}

/// An admin's pin reaches everyone in the channel, not people outside the server; members see it
/// listed, with who pinned it and when, and unpinning takes it out for everyone.
#[tokio::test]
async fn an_admin_pins_and_unpins_for_the_whole_channel() {
    let w = world().await;
    let id = message(&w.pool, &w.channel, &w.bob.0, "the plan for friday").await;
    let mut alice = w.join(&w.alice.1, &w.channel).await;
    let mut bob = w.join(&w.bob.1, &w.channel).await;
    // carol can't subscribe to a channel of a server she isn't in.
    let mut carol = w.join(&w.carol.1, &w.channel).await;

    let heard = pin(&mut alice, &id).await;
    let pinned = of_type(&heard, "message_pin");
    assert_eq!(pinned.len(), 1, "{heard:?}");
    assert_eq!(pinned[0]["messageId"], id.as_str());
    assert_eq!(pinned[0]["channelId"], w.channel.as_str());
    assert_eq!(pinned[0]["pinnedBy"], w.alice.0.as_str());
    assert!(pinned[0]["pinnedAt"].is_string());
    let to_bob = drain_messages(&mut bob).await;
    assert_eq!(of_type(&to_bob, "message_pin").len(), 1);
    assert!(drain_messages(&mut carol).await.is_empty());

    // Listed for members, and history pages carry the pin.
    assert_eq!(w.pins(&w.bob.1).await, [id.as_str()]);
    let (_, page) = w
        .get(&w.bob.1, &format!("/channels/{}/messages", w.channel))
        .await;
    assert_eq!(page["items"][0]["pinnedBy"], w.alice.0.as_str());
    // Pinning it again changes nothing and tells no one.
    assert!(of_type(&pin(&mut alice, &id).await, "message_pin").is_empty());

    let heard = unpin(&mut alice, &id).await;
    let unpinned = of_type(&heard, "message_pin");
    assert_eq!(unpinned.len(), 1);
    assert!(unpinned[0]["pinnedAt"].is_null() && unpinned[0]["pinnedBy"].is_null());
    assert_eq!(
        of_type(&drain_messages(&mut bob).await, "message_pin").len(),
        1
    );
    assert!(w.pins(&w.bob.1).await.is_empty());
    let (_, page) = w
        .get(&w.bob.1, &format!("/channels/{}/messages", w.channel))
        .await;
    assert!(page["items"][0].get("pinnedAt").is_none());
}

/// Members can't pin or unpin; the refusal comes back as an error and nothing changes.
#[tokio::test]
async fn members_cannot_pin_or_unpin() {
    let w = world().await;
    let id = message(&w.pool, &w.channel, &w.bob.0, "pin me").await;
    let mut bob = w.join(&w.bob.1, &w.channel).await;

    let heard = pin(&mut bob, &id).await;
    assert!(of_type(&heard, "message_pin").is_empty());
    assert_eq!(of_type(&heard, "error")[0]["message"], "Only admins can pin messages");
    assert!(w.pins(&w.bob.1).await.is_empty());

    let mut alice = w.join(&w.alice.1, &w.channel).await;
    pin(&mut alice, &id).await;
    drain_messages(&mut bob).await;
    let heard = unpin(&mut bob, &id).await;
    assert_eq!(of_type(&heard, "error").len(), 1);
    assert_eq!(w.pins(&w.bob.1).await, [id]);
}

/// A channel holds 50 pins: the 51st is refused with a plain message, and unpinning one makes room.
#[tokio::test]
async fn a_channel_holds_fifty_pins() {
    let w = world().await;
    for i in 0..50 {
        let id = message(&w.pool, &w.channel, &w.bob.0, &format!("pinned {i}")).await;
        sqlx::query("UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?")
            .bind(format!("2026-01-01T00:00:{i:02}Z"))
            .bind(&w.alice.0)
            .bind(&id)
            .execute(&w.pool)
            .await
            .unwrap();
    }
    let extra = message(&w.pool, &w.channel, &w.bob.0, "one too many").await;
    let mut alice = w.join(&w.alice.1, &w.channel).await;

    let heard = pin(&mut alice, &extra).await;
    assert!(of_type(&heard, "message_pin").is_empty());
    assert_eq!(
        of_type(&heard, "error")[0]["message"],
        "A channel can have 50 pinned messages. Unpin one to pin this."
    );
    let pins = w.pins(&w.bob.1).await;
    assert_eq!(pins.len(), 50);
    assert!(!pins.contains(&extra));

    unpin(&mut alice, &pins[0]).await;
    assert_eq!(of_type(&pin(&mut alice, &extra).await, "message_pin").len(), 1);
    assert_eq!(w.pins(&w.bob.1).await[0], extra);
}

/// The list comes newest pin first (not by when the messages were sent), with attachments, and a
/// pinned message that is deleted leaves it.
#[tokio::test]
async fn pins_list_newest_first_and_lose_deleted_messages() {
    let w = world().await;
    let old = message_at(&w.pool, &w.channel, &w.bob.0, "old", "2026-01-01T00:00:00Z").await;
    let mid = message_at(&w.pool, &w.channel, &w.bob.0, "mid", "2026-01-02T00:00:00Z").await;
    let new = message_at(&w.pool, &w.channel, &w.alice.0, "new", "2026-01-03T00:00:00Z").await;
    let photo = common::create_test_attachment(&w.pool, &w.bob.0, "plan.png", "image/png").await;
    sqlx::query("UPDATE attachments SET message_id = ? WHERE id = ?")
        .bind(&mid)
        .bind(&photo)
        .execute(&w.pool)
        .await
        .unwrap();
    let mut alice = w.join(&w.alice.1, &w.channel).await;
    for id in [&new, &old, &mid] {
        pin(&mut alice, id).await;
        // Pins a second apart can't share a timestamp.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    let (_, list) = w
        .get(&w.bob.1, &format!("/channels/{}/pins", w.channel))
        .await;
    assert_eq!(ids(&list), [mid.clone(), old.clone(), new.clone()]);
    assert_eq!(list[0]["attachments"][0]["id"], photo.as_str());

    send_json(
        &mut alice,
        &json!({"type": "delete_message", "messageId": new}),
    )
    .await;
    drain_messages(&mut alice).await;
    assert_eq!(w.pins(&w.bob.1).await, [mid, old]);
}

/// Nobody pins in, or lists the pins of, a channel of a server they aren't in.
#[tokio::test]
async fn another_servers_channel_is_refused() {
    let w = world().await;
    let theirs = message(&w.pool, &w.elsewhere, &w.carol.0, "carol's").await;
    let mut alice = w.join(&w.alice.1, &w.channel).await;

    let heard = pin(&mut alice, &theirs).await;
    assert_eq!(
        of_type(&heard, "error")[0]["message"],
        "Not a member of this server"
    );
    let pinned: Option<String> = sqlx::query_scalar("SELECT pinned_at FROM messages WHERE id = ?")
        .bind(&theirs)
        .fetch_one(&w.pool)
        .await
        .unwrap();
    assert_eq!(pinned, None);

    let (status, _) = w
        .get(&w.alice.1, &format!("/channels/{}/pins", w.elsewhere))
        .await;
    assert_eq!(status, 403);
    let (status, _) = w.get(&w.alice.1, "/channels/no-such-channel/pins").await;
    assert_eq!(status, 404);
}

/// `back_to` brings everything between the oldest message a client holds and the one it jumps
/// to, with some before it, in one request: the list stays one run down to the newest. At most
/// 1000 at a time, the newest of them, so it still joins on; the next request goes on from there.
#[tokio::test]
async fn history_back_to_a_message_comes_in_one_unbroken_run() {
    let w = world().await;
    let at = |i: i64| {
        (chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z").unwrap()
            + chrono::Duration::seconds(i))
        .to_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
    };
    let mut tx = w.pool.begin().await.unwrap();
    for i in 0..1100 {
        sqlx::query(
            "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(format!("m{i}"))
        .bind(&w.channel)
        .bind(&w.bob.0)
        .bind(format!("msg {i}"))
        .bind(at(i))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    let path = format!("/channels/{}/messages", w.channel);
    let range = |body: &Value| {
        let got = ids(&body["items"]);
        (got.first().cloned(), got.last().cloned(), got.len())
    };

    // The newest page is m1050..m1099; jumping to m1000 brings m975..m1049 (25 before it).
    let (_, newest) = w.get(&w.bob.1, &path).await;
    let cursor = newest["cursor"].as_str().unwrap().to_string();
    assert_eq!(cursor, at(1050));
    let (status, back) = w
        .get(&w.bob.1, &format!("{path}?cursor={cursor}&back_to={}", at(1000)))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        range(&back),
        (Some("m975".into()), Some("m1049".into()), 75)
    );
    assert_eq!(back["cursor"], at(975).as_str());
    assert_eq!(back["hasMore"], true);

    // m10 is further back than one request goes: the newest 1000 below the cursor come first...
    let (_, first) = w
        .get(&w.bob.1, &format!("{path}?cursor={cursor}&back_to={}", at(10)))
        .await;
    assert_eq!(
        range(&first),
        (Some("m50".into()), Some("m1049".into()), 1000)
    );
    assert_eq!(first["hasMore"], true);
    // ...then the rest, down to the start (fewer than 25 lie before m10).
    let next = first["cursor"].as_str().unwrap();
    let (_, rest) = w
        .get(&w.bob.1, &format!("{path}?cursor={next}&back_to={}", at(10)))
        .await;
    assert_eq!(range(&rest), (Some("m0".into()), Some("m49".into()), 50));
    assert_eq!(rest["hasMore"], false);
    assert_eq!(rest["cursor"], at(0).as_str());

    // Members only, like the pages.
    let (status, _) = w
        .get(&w.carol.1, &format!("{path}?cursor={cursor}&back_to={}", at(10)))
        .await;
    assert_eq!(status, 403);
}
