//! Per-server nicknames, as Discord's: everyone sets their own; admins set or clear other people's
//! with removal's rules; the server keeps them trimmed and checked, sends them with the members
//! and tells everyone when one changes; an admin's change to someone else's is recorded.

mod common;

use common::ws_helpers::{drain_messages, start_server, ws_connect, WsStream};
use serde_json::{json, Value};
use sqlx::SqlitePool;

type User = (String, String);

/// A server owned by "owner", with two admins and two members.
struct Server {
    base: String,
    pool: SqlitePool,
    id: String,
    owner: User,
    admin: User,
    admin2: User,
    member: User,
    member2: User,
}

async fn server() -> Server {
    let (base, pool) = start_server().await;
    let owner = common::create_test_user(&pool, "owner").await;
    let id = common::create_test_server(&pool, &owner.0, "TestServer").await;
    let mut others = Vec::new();
    for (name, role) in [
        ("admin", "admin"),
        ("admin2", "admin"),
        ("member", "member"),
        ("member2", "member"),
    ] {
        let user = common::create_test_user(&pool, name).await;
        common::add_member(&pool, &user.0, &id, role).await;
        others.push(user);
    }
    let [admin, admin2, member, member2] = others.try_into().unwrap();
    Server {
        base,
        pool,
        id,
        owner,
        admin,
        admin2,
        member,
        member2,
    }
}

impl Server {
    /// `token`'s user sets `user_id`'s nickname: the status and the answer.
    async fn set(&self, token: &str, user_id: &str, nickname: Value) -> (u16, Value) {
        let response = reqwest::Client::new()
            .put(format!(
                "{}/api/servers/{}/members/{user_id}/nickname",
                self.base, self.id
            ))
            .bearer_auth(token)
            .json(&json!({ "nickname": nickname }))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn status(&self, token: &str, user_id: &str, nickname: &str) -> u16 {
        self.set(token, user_id, json!(nickname)).await.0
    }

    async fn nickname(&self, user_id: &str) -> Option<String> {
        sqlx::query_scalar("SELECT nickname FROM memberships WHERE user_id = ? AND server_id = ?")
            .bind(user_id)
            .bind(&self.id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn members(&self, token: &str) -> Vec<Value> {
        reqwest::Client::new()
            .get(format!("{}/api/servers/{}/members", self.base, self.id))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    /// The audit log's entries: action, actor, target and details.
    async fn audit(&self) -> Vec<(String, String, String, Value)> {
        let rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT action, actor_id, target_id, details FROM audit_log WHERE server_id = ? ORDER BY id",
        )
        .bind(&self.id)
        .fetch_all(&self.pool)
        .await
        .unwrap();
        rows.into_iter()
            .map(|(action, actor, target, details)| {
                (
                    action,
                    actor,
                    target,
                    serde_json::from_str(&details).unwrap(),
                )
            })
            .collect()
    }

    async fn listen(&self, token: &str) -> WsStream {
        let mut ws = ws_connect(&self.base, token).await;
        drain_messages(&mut ws).await;
        ws
    }
}

fn nickname_events(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|e| e["type"] == "member_nickname_updated")
        .cloned()
        .collect()
}

#[tokio::test]
async fn everyone_sets_their_own_nickname() {
    let s = server().await;
    for who in [&s.owner, &s.admin, &s.member] {
        let (status, answer) = s.set(&who.1, &who.0, json!("  The Captain  ")).await;
        assert_eq!(status, 200);
        // Kept trimmed, and the answer says so.
        assert_eq!(answer, json!({ "nickname": "The Captain" }));
        assert_eq!(s.nickname(&who.0).await.as_deref(), Some("The Captain"));
    }
    // Two people may share one: it's a name, not a handle.
    assert_eq!(s.nickname(&s.member.0).await, s.nickname(&s.owner.0).await);
}

#[tokio::test]
async fn admins_change_members_and_only_the_owner_changes_admins() {
    let s = server().await;
    // Members change nobody else's.
    assert_eq!(s.status(&s.member.1, &s.member2.0, "Sidekick").await, 403);
    assert_eq!(s.status(&s.member.1, &s.admin.0, "Boss").await, 403);
    // Admins change members', not another admin's or the owner's.
    assert_eq!(s.status(&s.admin.1, &s.member.0, "Sidekick").await, 200);
    assert_eq!(s.status(&s.admin.1, &s.admin2.0, "Other").await, 403);
    assert_eq!(s.status(&s.admin.1, &s.owner.0, "Boss").await, 403);
    // The owner changes anyone's.
    assert_eq!(s.status(&s.owner.1, &s.admin2.0, "Deputy").await, 200);
    assert_eq!(s.status(&s.owner.1, &s.member2.0, "Rookie").await, 200);
    assert_eq!(s.nickname(&s.member.0).await.as_deref(), Some("Sidekick"));
    assert_eq!(s.nickname(&s.admin2.0).await.as_deref(), Some("Deputy"));
    assert_eq!(s.nickname(&s.admin.0).await, None);
    assert_eq!(s.nickname(&s.owner.0).await, None);
    // And clears them: null or an empty name.
    assert_eq!(
        s.set(&s.owner.1, &s.admin2.0, Value::Null).await,
        (200, json!({ "nickname": null }))
    );
    assert_eq!(s.status(&s.admin.1, &s.member.0, "").await, 200);
    assert_eq!(s.nickname(&s.admin2.0).await, None);
    assert_eq!(s.nickname(&s.member.0).await, None);
}

#[tokio::test]
async fn outsiders_and_strangers_are_refused() {
    let s = server().await;
    let (outsider_id, outsider) = common::create_test_user(&s.pool, "outsider").await;
    // Someone outside the server changes nothing in it, their own name included.
    assert_eq!(s.status(&outsider, &s.member.0, "Hi").await, 403);
    assert_eq!(s.status(&outsider, &outsider_id, "Hi").await, 403);
    // Someone who isn't a member has no nickname to set.
    assert_eq!(s.status(&s.owner.1, &outsider_id, "Hi").await, 404);
    assert_eq!(s.status(&s.owner.1, "nobody", "Hi").await, 404);
}

#[tokio::test]
async fn nicknames_are_checked_like_discords() {
    let s = server().await;
    let me = &s.member;
    // 1 to 32 characters, counted as characters.
    assert_eq!(s.status(&me.1, &me.0, &"x".repeat(33)).await, 400);
    assert_eq!(s.status(&me.1, &me.0, &"ü".repeat(32)).await, 200);
    assert_eq!(s.nickname(&me.0).await, Some("ü".repeat(32)));
    // No control characters, nothing that only draws blank.
    for bad in [
        "two\nlines",
        "tab\there",
        "\u{1b}[31mred",
        "\u{200B}",
        "a\u{202E}b",
    ] {
        let (status, answer) = s.set(&me.1, &me.0, json!(bad)).await;
        assert_eq!(status, 400, "{bad:?}");
        assert!(
            answer["error"]
                .as_str()
                .is_some_and(|e| e.contains("Nickname")),
            "{answer}"
        );
    }
    // A refused name leaves the old one as it was.
    assert_eq!(s.nickname(&me.0).await, Some("ü".repeat(32)));
    // Spaces alone clear it.
    assert_eq!(
        s.set(&me.1, &me.0, json!("   ")).await,
        (200, json!({ "nickname": null }))
    );
    assert_eq!(s.nickname(&me.0).await, None);
}

#[tokio::test]
async fn the_members_list_carries_nicknames() {
    let s = server().await;
    assert_eq!(s.status(&s.member.1, &s.member.0, "Sidekick").await, 200);
    let members = s.members(&s.member2.1).await;
    let of = |id: &str| members.iter().find(|m| m["userId"] == id).unwrap().clone();
    let member = of(&s.member.0);
    assert_eq!(member["nickname"], "Sidekick");
    assert_eq!(member["username"], "member");
    // Left out for someone without one, as older apps have always read it.
    assert!(of(&s.owner.0).get("nickname").is_none());
}

#[tokio::test]
async fn everyone_hears_a_change_and_nothing_when_it_stays() {
    let s = server().await;
    let mut owner = s.listen(&s.owner.1).await;
    let mut member2 = s.listen(&s.member2.1).await;

    assert_eq!(s.status(&s.member.1, &s.member.0, "Sidekick").await, 200);
    let expected = json!({
        "type": "member_nickname_updated",
        "serverId": s.id,
        "userId": s.member.0,
        "nickname": "Sidekick",
    });
    for ws in [&mut owner, &mut member2] {
        assert_eq!(
            nickname_events(&drain_messages(ws).await),
            std::slice::from_ref(&expected)
        );
    }

    // The same name again changes nothing, and nobody hears of it.
    assert_eq!(s.status(&s.member.1, &s.member.0, " Sidekick ").await, 200);
    assert!(nickname_events(&drain_messages(&mut owner).await).is_empty());

    // Cleared: the nickname is null.
    assert_eq!(s.status(&s.admin.1, &s.member.0, "").await, 200);
    let heard = nickname_events(&drain_messages(&mut member2).await);
    assert_eq!(heard.len(), 1);
    assert_eq!(heard[0]["nickname"], Value::Null);
    assert_eq!(heard[0]["userId"], s.member.0);
}

#[tokio::test]
async fn an_admins_change_to_someone_elses_is_recorded() {
    let s = server().await;
    // Your own isn't an admin action, whoever you are.
    assert_eq!(s.status(&s.member.1, &s.member.0, "Sidekick").await, 200);
    assert_eq!(s.status(&s.owner.1, &s.owner.0, "Boss").await, 200);
    assert!(s.audit().await.is_empty());

    assert_eq!(s.status(&s.admin.1, &s.member.0, "Rookie").await, 200);
    assert_eq!(s.status(&s.owner.1, &s.member.0, "").await, 200);
    // Nothing changed, nothing recorded.
    assert_eq!(s.status(&s.owner.1, &s.member.0, "").await, 200);
    assert_eq!(
        s.audit().await,
        [
            (
                "member_nickname".to_string(),
                s.admin.0.clone(),
                s.member.0.clone(),
                json!({ "from": "Sidekick", "to": "Rookie" })
            ),
            (
                "member_nickname".to_string(),
                s.owner.0.clone(),
                s.member.0.clone(),
                json!({ "from": "Rookie", "to": null })
            ),
        ]
    );
    // The log names the member by their username, and filters by the action.
    let page: Value = reqwest::Client::new()
        .get(format!(
            "{}/api/servers/{}/audit-log?action=member_nickname",
            s.base, s.id
        ))
        .bearer_auth(&s.owner.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items
        .iter()
        .all(|e| e["targetName"] == "member" && e["targetType"] == "member"));
}

/// Leaving takes the nickname with the membership: someone who comes back starts without one.
#[tokio::test]
async fn a_nickname_goes_with_the_membership() {
    let s = server().await;
    assert_eq!(s.status(&s.member.1, &s.member.0, "Sidekick").await, 200);
    let left = reqwest::Client::new()
        .delete(format!("{}/api/servers/{}/members/me", s.base, s.id))
        .bearer_auth(&s.member.1)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(left.as_u16(), 204);
    common::add_member(&s.pool, &s.member.0, &s.id, "member").await;
    assert_eq!(s.nickname(&s.member.0).await, None);
}
