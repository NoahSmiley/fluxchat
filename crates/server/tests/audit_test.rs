//! The audit log: every admin action records exactly one entry, with who did it, what it was
//! done to and the details; a room's own runner and room cleanup record nothing; the list is for
//! admins, newest first, filtered and paged; entries older than 90 days are swept.

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server_with, ws_connect};
use flux_server::audit;
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::Duration;

type User = (String, String);

/// A server owned by "owner", with an admin and a member.
struct Server {
    base: String,
    pool: SqlitePool,
    id: String,
    general: String,
    owner: User,
    admin: User,
    member: User,
}

/// An entry's columns: actor, action, target type, id and name, details.
type Row = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// An entry as the table holds it.
#[derive(Debug, PartialEq)]
struct Entry {
    actor: String,
    action: String,
    target_type: String,
    target_id: Option<String>,
    target_name: Option<String>,
    details: Value,
}

fn entry(actor: &User, action: &str, target: (&str, &str, &str), details: Value) -> Entry {
    Entry {
        actor: actor.0.clone(),
        action: action.into(),
        target_type: target.0.into(),
        target_id: Some(target.1.into()),
        target_name: Some(target.2.into()),
        details,
    }
}

async fn server() -> Server {
    server_with(common::test_config()).await
}

async fn server_with(config: flux_server::config::Config) -> Server {
    let (base, pool) = start_server_with(config).await;
    let owner = common::create_test_user(&pool, "owner").await;
    let id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    let admin = common::create_test_user(&pool, "admin").await;
    common::add_member(&pool, &admin.0, &id, "admin").await;
    let member = common::create_test_user(&pool, "member").await;
    common::add_member(&pool, &member.0, &id, "member").await;
    let general = sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ?")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
    Server {
        base,
        pool,
        id,
        general,
        owner,
        admin,
        member,
    }
}

impl Server {
    /// A request as `user`: the status and the JSON answer (null when there is none).
    async fn send(&self, user: &User, method: Method, path: &str, body: Value) -> (u16, Value) {
        let mut request = reqwest::Client::new()
            .request(method.clone(), format!("{}/api{path}", self.base))
            .bearer_auth(&user.1);
        if method != Method::GET && method != Method::DELETE {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status().as_u16();
        let text = response.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// `/servers/{id}` followed by `rest`.
    fn at(&self, rest: &str) -> String {
        format!("/servers/{}{rest}", self.id)
    }

    async fn entries(&self) -> Vec<Entry> {
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT actor_id, action, target_type, target_id, target_name, details
             FROM audit_log ORDER BY id",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap();
        rows.into_iter()
            .map(
                |(actor, action, target_type, target_id, target_name, details)| Entry {
                    actor,
                    action,
                    target_type,
                    target_id,
                    target_name,
                    details: details.map_or(Value::Null, |d| serde_json::from_str(&d).unwrap()),
                },
            )
            .collect()
    }

    /// Creates a channel as `user`: its id.
    async fn create(&self, user: &User, body: Value) -> String {
        let (status, channel) = self
            .send(user, Method::POST, &self.at("/channels"), body)
            .await;
        assert_eq!(status, 201, "{channel}");
        channel["id"].as_str().unwrap().to_string()
    }

    /// Writes an entry straight into the table.
    async fn insert(&self, actor: &User, action: &str, created_at: &str) {
        sqlx::query(
            "INSERT INTO audit_log (server_id, actor_id, action, target_type, created_at)
             VALUES (?, ?, ?, 'channels', ?)",
        )
        .bind(&self.id)
        .bind(&actor.0)
        .bind(action)
        .bind(created_at)
        .execute(&self.pool)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn role_changes_and_removals_are_recorded() {
    let s = server().await;
    let role = format!("/members/{}/role", s.member.0);
    for (user, to) in [
        (&s.owner, "admin"),
        (&s.owner, "admin"),
        (&s.owner, "member"),
    ] {
        let (status, _) = s
            .send(user, Method::PATCH, &role, json!({ "role": to }))
            .await;
        assert_eq!(status, 204);
    }
    let removal = s.at(&format!("/members/{}", s.member.0));
    let (status, _) = s
        .send(&s.admin, Method::DELETE, &removal, json!(null))
        .await;
    assert_eq!(status, 204);

    let member = ("member", s.member.0.as_str(), "member");
    assert_eq!(
        s.entries().await,
        [
            // Making an admin an admin again changes nothing, and nothing is recorded.
            entry(
                &s.owner,
                "member_role_update",
                member,
                json!({ "from": "member", "to": "admin" })
            ),
            entry(
                &s.owner,
                "member_role_update",
                member,
                json!({ "from": "admin", "to": "member" })
            ),
            entry(
                &s.admin,
                "member_remove",
                member,
                json!({ "role": "member" })
            ),
        ]
    );
}

#[tokio::test]
async fn channel_and_category_changes_are_recorded() {
    let s = server().await;
    let games = s
        .create(&s.owner, json!({ "name": "games", "type": "category" }))
        .await;
    let memes = s
        .create(
            &s.owner,
            json!({ "name": "memes", "type": "text", "parentId": games }),
        )
        .await;
    let lounge = s
        .create(
            &s.admin,
            json!({ "name": "lounge", "type": "voice", "bitrate": 64000 }),
        )
        .await;
    for (id, body) in [
        (&memes, json!({ "name": "dank-memes" })),
        (&lounge, json!({ "name": "hangout", "bitrate": 96000 })),
        // Nothing changes: nothing to record.
        (&lounge, json!({ "name": "hangout" })),
    ] {
        let path = s.at(&format!("/channels/{id}"));
        let (status, _) = s.send(&s.owner, Method::PATCH, &path, body).await;
        assert_eq!(status, 200);
    }
    let (status, _) = s
        .send(
            &s.owner,
            Method::DELETE,
            &s.at(&format!("/channels/{games}")),
            json!(null),
        )
        .await;
    assert_eq!(status, 204);
    let reorder = json!({ "items": [{ "id": s.general, "parentId": null, "position": 7 }] });
    let (status, _) = s
        .send(&s.admin, Method::PUT, &s.at("/channels/reorder"), reorder)
        .await;
    assert_eq!(status, 204);

    let mut entries = s.entries().await;
    let reordered = entries.pop().unwrap();
    assert_eq!(
        entries,
        [
            entry(
                &s.owner,
                "channel_create",
                ("category", &games, "games"),
                json!(null)
            ),
            entry(
                &s.owner,
                "channel_create",
                ("channel", &memes, "memes"),
                json!({ "parent": "games" })
            ),
            entry(
                &s.admin,
                "channel_create",
                ("voice_channel", &lounge, "lounge"),
                json!(null)
            ),
            entry(
                &s.owner,
                "channel_update",
                ("channel", &memes, "memes"),
                json!({ "name": { "from": "memes", "to": "dank-memes" } })
            ),
            entry(
                &s.owner,
                "channel_update",
                ("voice_channel", &lounge, "lounge"),
                json!({ "name": { "from": "lounge", "to": "hangout" }, "bitrate": { "from": 64000, "to": 96000 } })
            ),
            entry(
                &s.owner,
                "channel_delete",
                ("category", &games, "games"),
                json!({ "channels": ["dank-memes"] })
            ),
        ]
    );
    assert_eq!(
        reordered,
        Entry {
            actor: s.admin.0.clone(),
            action: "channel_reorder".into(),
            target_type: "channels".into(),
            target_id: None,
            target_name: None,
            details: json!({ "moved": 1 }),
        }
    );
}

/// Any member may open a room and runs the one they open: their changes to it are their own
/// business. An admin changing or deleting a room someone else runs is recorded.
#[tokio::test]
async fn only_admins_changing_someone_elses_room_are_recorded() {
    let s = server().await;
    let room = s
        .create(
            &s.member,
            json!({ "name": "Late night", "type": "voice", "isRoom": true }),
        )
        .await;
    let path = s.at(&format!("/channels/{room}"));
    for body in [json!({ "name": "later" }), json!({ "isLocked": true })] {
        let (status, _) = s.send(&s.member, Method::PATCH, &path, body).await;
        assert_eq!(status, 200);
    }
    assert_eq!(s.entries().await, []);

    let (status, _) = s
        .send(&s.admin, Method::PATCH, &path, json!({ "isLocked": false }))
        .await;
    assert_eq!(status, 200);
    let (status, _) = s.send(&s.admin, Method::DELETE, &path, json!(null)).await;
    assert_eq!(status, 204);

    // A room its runner closes is not recorded either.
    let own = s
        .create(
            &s.member,
            json!({ "name": "Mine", "type": "voice", "isRoom": true }),
        )
        .await;
    let own_path = s.at(&format!("/channels/{own}"));
    let (status, _) = s
        .send(&s.member, Method::DELETE, &own_path, json!(null))
        .await;
    assert_eq!(status, 204);

    assert_eq!(
        s.entries().await,
        [
            entry(
                &s.admin,
                "channel_update",
                ("room", &room, "later"),
                json!({ "locked": { "from": true, "to": false } })
            ),
            entry(
                &s.admin,
                "channel_delete",
                ("room", &room, "later"),
                json!(null)
            ),
        ]
    );
}

/// A room that empties is cleaned up on its own, unrecorded.
#[tokio::test]
async fn room_cleanup_records_nothing() {
    let s = server_with(flux_server::config::Config {
        room_cleanup_delay_secs: 0,
        ..common::test_config()
    })
    .await;
    let room = s
        .create(
            &s.member,
            json!({ "name": "Nobody came", "type": "voice", "isRoom": true }),
        )
        .await;
    let gone = async {
        loop {
            let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels WHERE id = ?")
                .bind(&room)
                .fetch_one(&s.pool)
                .await
                .unwrap();
            if left == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), gone)
        .await
        .expect("the empty room is cleaned up");
    assert_eq!(s.entries().await, []);
}

/// An admin moving someone into another room.
#[tokio::test]
async fn moves_are_recorded() {
    let s = server().await;
    let lounge = common::create_voice_channel(&s.pool, &s.id, "Lounge").await;
    let other = common::create_voice_channel(&s.pool, &s.id, "Other").await;
    let mut member = ws_connect(&s.base, &s.member.1).await;
    send_json(
        &mut member,
        &json!({"type": "voice_state_update", "channelId": lounge, "action": "join", "e2ee": 1}),
    )
    .await;
    drain_messages(&mut member).await;

    let path = s.at(&format!("/rooms/{lounge}/move"));
    let body = json!({ "userId": s.member.0, "targetChannelId": other });
    let (status, _) = s.send(&s.owner, Method::POST, &path, body).await;
    assert_eq!(status, 204);
    assert_eq!(
        s.entries().await,
        [entry(
            &s.owner,
            "member_move",
            ("member", &s.member.0, "member"),
            json!({ "fromId": lounge, "from": "Lounge", "toId": other, "to": "Other" })
        )]
    );
}

/// A message deleted by an admin is recorded by its author and channel, never its text; one
/// its author deletes is not.
#[tokio::test]
async fn messages_deleted_by_someone_else_are_recorded() {
    let s = server().await;
    for (id, sender) in [("m1", &s.member.0), ("m2", &s.member.0)] {
        sqlx::query(
            "INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'secret words', '')",
        )
        .bind(id)
        .bind(&s.general)
        .bind(sender)
        .execute(&s.pool)
        .await
        .unwrap();
    }
    for (user, id) in [(&s.admin, "m1"), (&s.member, "m2")] {
        let mut ws = ws_connect(&s.base, &user.1).await;
        send_json(&mut ws, &json!({"type": "delete_message", "messageId": id})).await;
        drain_messages(&mut ws).await;
    }

    let entries = s.entries().await;
    assert_eq!(
        entries,
        [entry(
            &s.admin,
            "message_delete",
            ("message", "m1", "member"),
            json!({ "authorId": s.member.0, "channelId": s.general, "channel": "general" })
        )]
    );
    assert!(!format!("{entries:?}").contains("secret"));
}

#[tokio::test]
async fn emoji_sounds_and_server_settings_are_recorded() {
    let s = server().await;
    let image = common::create_test_attachment(&s.pool, &s.owner.0, "party.png", "image/png").await;
    let (status, emoji) = s
        .send(
            &s.owner,
            Method::POST,
            &s.at("/emojis"),
            json!({ "name": "party", "attachmentId": image }),
        )
        .await;
    assert_eq!(status, 201);
    let emoji = emoji["id"].as_str().unwrap().to_string();
    let (status, _) = s
        .send(
            &s.owner,
            Method::DELETE,
            &s.at(&format!("/emojis/{emoji}")),
            json!(null),
        )
        .await;
    assert_eq!(status, 204);

    let audio = common::create_test_attachment(&s.pool, &s.owner.0, "horn.mp3", "audio/mpeg").await;
    let new_sound =
        json!({ "name": "airhorn", "emoji": "📯", "audioAttachmentId": audio, "volume": 0.8 });
    let (status, sound) = s
        .send(&s.owner, Method::POST, &s.at("/soundboard"), new_sound)
        .await;
    assert_eq!(status, 201);
    let sound = sound["id"].as_str().unwrap().to_string();
    let sound_path = s.at(&format!("/soundboard/{sound}"));
    let edit = json!({ "name": "horn", "emoji": "📯", "volume": 0.5 });
    let (status, _) = s.send(&s.owner, Method::PATCH, &sound_path, edit).await;
    assert_eq!(status, 200);
    let (status, _) = s
        .send(&s.owner, Method::DELETE, &sound_path, json!(null))
        .await;
    assert_eq!(status, 204);

    let (status, _) = s
        .send(
            &s.admin,
            Method::PATCH,
            &s.at(""),
            json!({ "name": "Renamed" }),
        )
        .await;
    assert_eq!(status, 200);

    assert_eq!(
        s.entries().await,
        [
            entry(
                &s.owner,
                "emoji_create",
                ("emoji", &emoji, "party"),
                json!(null)
            ),
            entry(
                &s.owner,
                "emoji_delete",
                ("emoji", &emoji, "party"),
                json!(null)
            ),
            entry(
                &s.owner,
                "sound_create",
                ("sound", &sound, "airhorn"),
                json!({ "emoji": "📯" })
            ),
            entry(
                &s.owner,
                "sound_update",
                ("sound", &sound, "airhorn"),
                json!({ "name": { "from": "airhorn", "to": "horn" }, "volume": { "from": 0.8, "to": 0.5 } })
            ),
            entry(
                &s.owner,
                "sound_delete",
                ("sound", &sound, "horn"),
                json!(null)
            ),
            entry(
                &s.admin,
                "server_update",
                ("server", &s.id, "TestServer"),
                json!({ "name": { "from": "TestServer", "to": "Renamed" } })
            ),
        ]
    );
}

/// Recording is never why an action fails.
#[tokio::test]
async fn a_failure_to_record_does_not_fail_the_action() {
    let s = server().await;
    sqlx::query("DROP TABLE audit_log")
        .execute(&s.pool)
        .await
        .unwrap();
    let path = s.at(&format!("/channels/{}", s.general));
    let (status, channel) = s
        .send(&s.owner, Method::PATCH, &path, json!({ "name": "lobby" }))
        .await;
    assert_eq!((status, &channel["name"]), (200, &json!("lobby")));
}

/// Only the owner and admins read the log.
#[tokio::test]
async fn the_log_is_for_admins() {
    let s = server().await;
    let (_, outsider) = common::create_test_user(&s.pool, "outsider").await;
    let outsider = (String::new(), outsider);
    for (user, expected) in [
        (&s.member, 403),
        (&outsider, 403),
        (&s.admin, 200),
        (&s.owner, 200),
    ] {
        let (status, _) = s
            .send(user, Method::GET, &s.at("/audit-log"), json!(null))
            .await;
        assert_eq!(status, expected);
    }
}

/// Newest first, 50 at a time; entries made in the same instant are neither lost nor repeated
/// across pages. Each comes with who did it, their avatar as an absolute URL.
#[tokio::test]
async fn the_log_pages_newest_first() {
    let s = server().await;
    let image = format!("/api/profile-images/{}.png", "a".repeat(64));
    sqlx::query(r#"UPDATE "user" SET image = ? WHERE id = ?"#)
        .bind(&image)
        .bind(&s.owner.0)
        .execute(&s.pool)
        .await
        .unwrap();
    // 30 at one instant, then 40 a second apart.
    for _ in 0..30 {
        s.insert(&s.owner, "channel_reorder", "2026-12-01T10:00:00.000000Z")
            .await;
    }
    for i in 0..40 {
        let at = format!("2026-12-02T10:00:{i:02}.000000Z");
        s.insert(&s.owner, "channel_reorder", &at).await;
    }

    let (status, first) = s
        .send(&s.admin, Method::GET, &s.at("/audit-log"), json!(null))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        (first["items"].as_array().unwrap().len(), &first["hasMore"]),
        (50, &json!(true))
    );
    assert_eq!(first["retentionDays"], 90);
    let cursor = first["cursor"].as_i64().unwrap();
    let (_, second) = s
        .send(
            &s.admin,
            Method::GET,
            &s.at(&format!("/audit-log?cursor={cursor}")),
            json!(null),
        )
        .await;
    assert_eq!(
        (
            second["items"].as_array().unwrap().len(),
            &second["hasMore"]
        ),
        (20, &json!(false))
    );

    let items: Vec<&Value> = first["items"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["items"].as_array().unwrap())
        .collect();
    let keys: Vec<(String, i64)> = items
        .iter()
        .map(|e| {
            (
                e["createdAt"].as_str().unwrap().to_string(),
                e["id"].as_i64().unwrap(),
            )
        })
        .collect();
    let mut newest_first = keys.clone();
    newest_first.sort_by(|a, b| b.cmp(a));
    newest_first.dedup();
    assert_eq!(keys, newest_first, "newest first, each entry once");
    assert_eq!(keys.len(), 70);

    let actor = &items[0]["actor"];
    assert_eq!(
        (&actor["id"], &actor["username"], &actor["image"]),
        (
            &json!(s.owner.0),
            &json!("owner"),
            &json!(format!("http://localhost:3001{image}"))
        )
    );
    assert_eq!(
        first["actors"],
        json!([{ "id": s.owner.0, "username": "owner", "image": format!("http://localhost:3001{image}") }])
    );
}

/// The log narrows to an action, a group of actions, or who acted; an unknown action is refused.
#[tokio::test]
async fn the_log_filters_by_action_and_who_acted() {
    let s = server().await;
    let at = |i: u32| format!("2026-12-02T10:00:{i:02}.000000Z");
    s.insert(&s.owner, "member_remove", &at(1)).await;
    s.insert(&s.admin, "channel_create", &at(2)).await;
    s.insert(&s.admin, "channel_delete", &at(3)).await;
    s.insert(&s.owner, "message_delete", &at(4)).await;

    let actions = |page: &Value| -> Vec<String> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["action"].as_str().unwrap().to_string())
            .collect()
    };
    for (query, expected) in [
        ("action=member_remove", vec!["member_remove"]),
        (
            "action=channel_create,channel_delete",
            vec!["channel_delete", "channel_create"],
        ),
        (
            &format!("actor={}", s.owner.0) as &str,
            vec!["message_delete", "member_remove"],
        ),
        (
            &format!("actor={}&action=channel_delete,message_delete", s.admin.0) as &str,
            vec!["channel_delete"],
        ),
    ] {
        let (status, page) = s
            .send(
                &s.owner,
                Method::GET,
                &s.at(&format!("/audit-log?{query}")),
                json!(null),
            )
            .await;
        assert_eq!(status, 200, "{query}");
        assert_eq!(actions(&page), expected, "{query}");
        // The who filter lists everyone in the log, whatever the filters.
        assert_eq!(page["actors"].as_array().unwrap().len(), 2, "{query}");
    }
    let (status, _) = s
        .send(
            &s.owner,
            Method::GET,
            &s.at("/audit-log?action=drop_table"),
            json!(null),
        )
        .await;
    assert_eq!(status, 400);
}

/// Entries are kept for 90 days.
#[tokio::test]
async fn the_sweep_removes_entries_older_than_90_days() {
    let s = server().await;
    let now = chrono::Utc::now();
    let days_ago = |days: i64| audit::timestamp(now - chrono::Duration::days(days));
    s.insert(&s.owner, "member_remove", &days_ago(91)).await;
    s.insert(&s.owner, "channel_create", &days_ago(89)).await;
    s.insert(&s.owner, "channel_delete", &days_ago(0)).await;

    assert_eq!(audit::sweep(&s.pool).await.unwrap(), 1);
    let left: Vec<String> = s.entries().await.into_iter().map(|e| e.action).collect();
    assert_eq!(left, ["channel_create", "channel_delete"]);
    assert_eq!(audit::RETENTION_DAYS, 90);
}
