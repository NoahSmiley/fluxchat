//! One-use codes (crates/server/src/account_codes.rs, routes/auth/codes.rs, routes/account_codes.rs):
//! an invite makes an account, a reset sets a member's password, each once, for a week, while
//! whoever made it still may; and the server's own, for its owner.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::accounts::{auth_key, dm_vault, new_password, user_with_password};
use common::{add_member, create_test_server};
use flux_server::account_codes::{self, First};
use flux_server::routes::auth::WRONG_PER_HOUR;
use serde_json::{json, Value};
use sqlx::SqlitePool;

struct Community {
    server: TestServer,
    state: std::sync::Arc<flux_server::AppState>,
    pool: SqlitePool,
    id: String,
    owner: String,
    admin: (String, String),
    member: (String, String),
}

/// olivia owns it, adam is an admin, mia a member; each one's password is their name.
async fn community() -> Community {
    let pool = common::setup_test_db().await;
    let state = common::test_state(pool.clone(), common::test_config());
    let server = common::serve_state(state.clone());
    let (owner_id, owner) = user_with_password(&pool, "olivia").await;
    let id = create_test_server(&pool, &owner_id, "Test Server").await;
    let admin = user_with_password(&pool, "adam").await;
    add_member(&pool, &admin.0, &id, "admin").await;
    let member = user_with_password(&pool, "mia").await;
    add_member(&pool, &member.0, &id, "member").await;
    Community { server, state, pool, id, owner, admin, member }
}

impl Community {
    async fn post(&self, path: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
        let mut req = self.server.post(path);
        if let Some(token) = token {
            req = req.authorization_bearer(token);
        }
        let res = req.json(&body).await;
        (res.status_code(), serde_json::from_str(&res.text()).unwrap_or(Value::Null))
    }

    async fn invite(&self, token: &str) -> (StatusCode, Value) {
        self.post(&format!("/api/servers/{}/codes", self.id), Some(token), json!({})).await
    }

    async fn reset_code(&self, token: &str, whose: &str) -> (StatusCode, Value) {
        self.post(&format!("/api/servers/{}/members/{whose}/password-code", self.id), Some(token), json!({})).await
    }

    async fn list(&self, token: &str) -> (StatusCode, Value) {
        let res = self.server.get(&format!("/api/servers/{}/codes", self.id)).authorization_bearer(token).await;
        (res.status_code(), res.json())
    }

    async fn cancel(&self, token: &str, id: &Value) -> StatusCode {
        let path = format!("/api/servers/{}/codes/{}", self.id, id.as_str().unwrap());
        self.server.delete(&path).authorization_bearer(token).await.status_code()
    }

    async fn check(&self, code: &Value) -> (StatusCode, Value) {
        self.post("/api/auth/code/check", None, json!({ "code": code })).await
    }

    async fn join(&self, code: &Value, username: &str, password: &str) -> (StatusCode, Value) {
        self.post("/api/auth/code/join", None, with(new_password(password), &[("code", code.clone()), ("username", json!(username))])).await
    }

    async fn reset(&self, code: &Value, password: &str) -> (StatusCode, Value) {
        self.post("/api/auth/code/reset", None, with(new_password(password), &[("code", code.clone())])).await
    }

    async fn signs_in(&self, login: &str, password: &str) -> bool {
        self.post("/api/auth/password/login", None, json!({ "login": login, "authKey": auth_key(password) })).await.0 == StatusCode::OK
    }

    async fn alive(&self, token: &str) -> bool {
        !self.server.get("/api/auth/get-session").authorization_bearer(token).await.json::<Value>().is_null()
    }
}

fn with(mut body: Value, fields: &[(&str, Value)]) -> Value {
    for (name, value) in fields {
        body[name] = value.clone();
    }
    body
}

fn reason((status, body): &(StatusCode, Value)) -> (StatusCode, &str) {
    (*status, body["reason"].as_str().unwrap_or_default())
}

#[tokio::test]
async fn an_invite_makes_an_account_once() {
    let c = community().await;
    let (status, made) = c.invite(&c.admin.1).await;
    assert_eq!(status, StatusCode::CREATED);
    let code = made["code"].as_str().unwrap();
    assert!(code.len() == 12 && code.bytes().all(|b| b.is_ascii_digit()), "{code}");

    // Typed as it is read out, it says what it is for, and is still there to use.
    let spaced = json!(account_codes::grouped(code));
    assert_eq!(c.check(&spaced).await, (StatusCode::OK, json!({ "kind": "invite" })));
    let (status, joined) = c.join(&spaced, " Noor ", "noor's password").await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    assert_eq!(joined["user"]["username"], "Noor");
    assert_eq!(joined["vault"], json!({ "dmVault": null, "epoch": 0 }));
    let token = joined["token"].as_str().unwrap();
    assert!(c.alive(token).await);
    let role: String = sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ? AND server_id = ?")
        .bind(joined["user"]["id"].as_str().unwrap())
        .bind(&c.id)
        .fetch_one(&c.pool)
        .await
        .unwrap();
    assert_eq!(role, "member");
    assert!(c.signs_in("noor", "noor's password").await);

    // Used up.
    assert_eq!(reason(&c.check(&made["code"]).await), (StatusCode::GONE, "used"));
    assert_eq!(reason(&c.join(&made["code"], "second", "p").await), (StatusCode::GONE, "used"));
    let users: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "user""#).fetch_one(&c.pool).await.unwrap();
    assert_eq!(users, 4);
}

/// Everyone's member list hears of them.
#[tokio::test]
async fn the_community_hears_of_someone_new() {
    use common::ws_helpers::{drain_messages, start_server_with, ws_connect};
    let (base, pool) = start_server_with(common::test_config()).await;
    let (owner_id, owner) = user_with_password(&pool, "olivia").await;
    let id = create_test_server(&pool, &owner_id, "Test Server").await;
    let mut ws = ws_connect(&base, &owner).await;
    drain_messages(&mut ws).await;
    let http = reqwest::Client::new();
    let made: Value = http
        .post(format!("{base}/api/servers/{id}/codes"))
        .bearer_auth(&owner)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let body = with(new_password("p"), &[("code", made["code"].clone()), ("username", json!("noor"))]);
    let res = http.post(format!("{base}/api/auth/code/join")).json(&body).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let heard = drain_messages(&mut ws).await.into_iter().find(|e| e["type"] == "member_joined").expect("member_joined");
    assert_eq!((&heard["username"], &heard["role"], &heard["serverId"]), (&json!("noor"), &json!("member"), &json!(id)));
}

#[tokio::test]
async fn a_username_must_be_free_and_valid_and_the_code_keeps() {
    let c = community().await;
    let code = c.invite(&c.owner).await.1["code"].clone();
    for taken in ["mia", "MIA"] {
        assert_eq!(reason(&c.join(&code, taken, "p").await), (StatusCode::CONFLICT, "username_taken"), "{taken}");
    }
    for bad in ["", "x", "has space", "at@sign", &"a".repeat(33)] {
        assert_eq!(c.join(&code, bad, "p").await.0, StatusCode::BAD_REQUEST, "{bad:?}");
    }
    let mut weak = with(new_password("p"), &[("code", code.clone()), ("username", json!("noor"))]);
    weak["kdf"]["t"] = json!(1);
    assert_eq!(c.post("/api/auth/code/join", None, weak).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(c.join(&code, "noor", "p").await.0, StatusCode::OK);
}

/// Of many using one invite at once, one gets in.
#[tokio::test]
async fn an_invite_used_by_many_at_once_lets_one_in() {
    let c = community().await;
    let code = c.invite(&c.owner).await.1["code"].clone();
    let names: Vec<String> = (0..8).map(|i| format!("racer-{i}")).collect();
    let results = futures::future::join_all(names.iter().map(|n| c.join(&code, n, "p"))).await;
    assert_eq!(results.iter().filter(|r| r.0 == StatusCode::OK).count(), 1, "{results:?}");
    let made: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "user" WHERE username LIKE 'racer-%'"#).fetch_one(&c.pool).await.unwrap();
    assert_eq!(made, 1);
}

#[tokio::test]
async fn a_reset_code_sets_a_new_password_and_ends_every_session() {
    let c = community().await;
    let (mia, before) = &c.member;
    let vault = json!({ "authKey": auth_key("mia"), "dmVault": dm_vault(1), "epoch": 0 });
    assert_eq!(c.post("/api/auth/password/vault", Some(before), vault).await.0, StatusCode::OK);
    let (status, made) = c.reset_code(&c.admin.1, mia).await;
    assert_eq!(status, StatusCode::CREATED);
    // Nothing changes until it is used.
    assert!(c.alive(before).await && c.signs_in("mia", "mia").await);
    assert_eq!(c.check(&made["code"]).await, (StatusCode::OK, json!({ "kind": "reset", "username": "mia" })));

    // It makes no account, and an invite resets nobody.
    assert_eq!(reason(&c.join(&made["code"], "noor", "p").await), (StatusCode::NOT_FOUND, "invalid"));
    let invite = c.invite(&c.owner).await.1["code"].clone();
    assert_eq!(reason(&c.reset(&invite, "p").await), (StatusCode::NOT_FOUND, "invalid"));

    let (status, answer) = c.reset(&made["code"], "a new one").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["user"]["id"], json!(mia));
    assert_eq!(answer["vault"], json!({ "dmVault": null, "epoch": 1 }));
    assert!(c.alive(answer["token"].as_str().unwrap()).await);
    assert!(!c.alive(before).await);
    assert!(!c.signs_in("mia", "mia").await && c.signs_in("mia", "a new one").await);
    assert_eq!(reason(&c.reset(&made["code"], "again").await), (StatusCode::GONE, "used"));
    // Nobody else was signed out.
    assert!(c.alive(&c.owner).await && c.alive(&c.admin.1).await);
}

#[tokio::test]
async fn a_new_reset_code_replaces_the_one_before() {
    let c = community().await;
    let first = c.reset_code(&c.owner, &c.member.0).await.1["code"].clone();
    let second = c.reset_code(&c.owner, &c.member.0).await.1["code"].clone();
    assert_eq!(reason(&c.check(&first).await), (StatusCode::NOT_FOUND, "invalid"));
    assert_eq!(c.check(&second).await.0, StatusCode::OK);
}

/// Whoever holds a reset code can sign in as the person, so it takes outranking them.
#[tokio::test]
async fn only_whoever_outranks_someone_resets_them() {
    let c = community().await;
    let owner_id: String = sqlx::query_scalar("SELECT owner_id FROM servers").fetch_one(&c.pool).await.unwrap();
    let (adam, mia) = (&c.admin.0, &c.member.0);
    let second = user_with_password(&c.pool, "ada").await;
    add_member(&c.pool, &second.0, &c.id, "admin").await;
    for (token, whose, expected) in [
        (&c.owner, adam, StatusCode::CREATED),
        (&c.owner, mia, StatusCode::CREATED),
        (&c.admin.1, mia, StatusCode::CREATED),
        (&c.admin.1, &second.0, StatusCode::FORBIDDEN),
        (&c.admin.1, &owner_id, StatusCode::FORBIDDEN),
        (&c.admin.1, adam, StatusCode::BAD_REQUEST),
        (&c.owner, &owner_id, StatusCode::BAD_REQUEST),
        (&c.member.1, adam, StatusCode::FORBIDDEN),
        (&c.member.1, mia, StatusCode::FORBIDDEN),
        (&c.owner, &"nobody".to_string(), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(c.reset_code(token, whose).await.0, expected, "{whose}");
    }
}

/// An admin taken off takes their codes along; and a member made an admin since is out of an
/// admin's reach.
#[tokio::test]
async fn a_code_works_only_while_its_maker_may_make_it() {
    let c = community().await;
    let set_role = |user: String, role: &'static str| {
        let pool = c.pool.clone();
        async move {
            sqlx::query("UPDATE memberships SET role = ? WHERE user_id = ?").bind(role).bind(user).execute(&pool).await.unwrap();
        }
    };
    let invite = c.invite(&c.admin.1).await.1["code"].clone();
    let reset = c.reset_code(&c.admin.1, &c.member.0).await.1["code"].clone();
    set_role(c.member.0.clone(), "admin").await;
    assert_eq!(reason(&c.reset(&reset, "p").await), (StatusCode::NOT_FOUND, "invalid"));
    set_role(c.member.0.clone(), "member").await;
    assert_eq!(c.check(&reset).await.0, StatusCode::OK);
    set_role(c.admin.0.clone(), "member").await;
    for code in [&invite, &reset] {
        assert_eq!(reason(&c.check(code).await), (StatusCode::NOT_FOUND, "invalid"));
    }
    assert_eq!(c.join(&invite, "noor", "p").await.0, StatusCode::NOT_FOUND);
    // Out of the server altogether, the same.
    set_role(c.admin.0.clone(), "admin").await;
    sqlx::query("DELETE FROM memberships WHERE user_id = ?").bind(&c.admin.0).execute(&c.pool).await.unwrap();
    assert_eq!(c.check(&invite).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn an_expired_code_says_so_and_goes_a_week_later() {
    let c = community().await;
    let code = c.invite(&c.owner).await.1["code"].clone();
    let age = |days: i64| {
        let pool = c.pool.clone();
        async move {
            let at = (chrono::Utc::now() - chrono::Duration::days(days)).to_rfc3339();
            sqlx::query("UPDATE account_codes SET expires_at = ?").bind(at).execute(&pool).await.unwrap();
        }
    };
    age(1).await;
    assert_eq!(reason(&c.join(&code, "noor", "p").await), (StatusCode::GONE, "expired"));
    assert_eq!(c.list(&c.owner).await.1.as_array().unwrap().len(), 1);
    age(8).await;
    c.invite(&c.owner).await;
    assert_eq!(c.list(&c.owner).await.1.as_array().unwrap().len(), 1);
    assert_eq!(reason(&c.check(&code).await), (StatusCode::NOT_FOUND, "invalid"));
}

#[tokio::test]
async fn admins_see_and_cancel_codes_but_never_their_digits() {
    let c = community().await;
    let path = format!("/api/servers/{}/codes", c.id);
    let (status, invite) = c.post(&path, Some(&c.owner), json!({ "note": "  for Noor " })).await;
    assert_eq!(status, StatusCode::CREATED);
    let reset = c.reset_code(&c.admin.1, &c.member.0).await.1;
    let (status, list) = c.list(&c.admin.1).await;
    assert_eq!(status, StatusCode::OK);
    let entries = list.as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!((&entries[0]["kind"], &entries[0]["username"], &entries[0]["createdBy"]), (&json!("reset"), &json!("mia"), &json!("adam")));
    assert_eq!((&entries[1]["kind"], &entries[1]["note"], &entries[1]["usedAt"]), (&json!("invite"), &json!("for Noor"), &Value::Null));
    for made in [&invite, &reset] {
        assert!(!list.to_string().contains(made["code"].as_str().unwrap()));
        let rows: Vec<(String,)> = sqlx::query_as("SELECT id || hash || COALESCE(note, '') FROM account_codes").fetch_all(&c.pool).await.unwrap();
        assert!(rows.iter().all(|r| !r.0.contains(made["code"].as_str().unwrap())));
    }

    // Members have no part in any of it.
    assert_eq!(c.list(&c.member.1).await.0, StatusCode::FORBIDDEN);
    assert_eq!(c.invite(&c.member.1).await.0, StatusCode::FORBIDDEN);
    assert_eq!(c.cancel(&c.member.1, &invite["id"]).await, StatusCode::FORBIDDEN);
    assert_eq!(c.check(&invite["code"]).await.0, StatusCode::OK);

    assert_eq!(c.cancel(&c.admin.1, &invite["id"]).await, StatusCode::NO_CONTENT);
    assert_eq!(c.check(&invite["code"]).await.0, StatusCode::NOT_FOUND);
    assert_eq!(c.cancel(&c.admin.1, &invite["id"]).await, StatusCode::NOT_FOUND);
    // One used stays on the list, with who used it, and can't be cancelled.
    c.reset(&reset["code"], "p").await;
    assert_eq!(c.cancel(&c.owner, &reset["id"]).await, StatusCode::NOT_FOUND);
    assert_eq!(c.list(&c.owner).await.1[0]["usedBy"], "mia");
    assert_eq!(c.post(&path, Some(&c.owner), json!({ "note": "n".repeat(65) })).await.0, StatusCode::BAD_REQUEST);

    // The audit log has who did what to whom, and no code.
    let audit: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT action, target_name FROM audit_log ORDER BY rowid").fetch_all(&c.pool).await.unwrap();
    let expected = [("invite_create", "for Noor"), ("member_password_code", "mia"), ("code_cancel", "for Noor")];
    assert_eq!(audit, expected.map(|(a, n)| (a.to_string(), Some(n.to_string()))));
}

#[tokio::test]
async fn only_so_many_invites_are_open_at_once() {
    let c = community().await;
    for _ in 0..50 {
        assert_eq!(c.invite(&c.owner).await.0, StatusCode::CREATED);
    }
    assert_eq!(c.invite(&c.owner).await.0, StatusCode::CONFLICT);
    // Resetting someone isn't held off by them.
    assert_eq!(c.reset_code(&c.owner, &c.member.0).await.0, StatusCode::CREATED);
    let first = c.list(&c.owner).await.1[1]["id"].clone();
    c.cancel(&c.owner, &first).await;
    assert_eq!(c.invite(&c.owner).await.0, StatusCode::CREATED);
}

#[tokio::test]
async fn guessing_codes_is_limited_per_address_and_for_everyone() {
    let c = community().await;
    let code = c.invite(&c.owner).await.1["code"].clone();
    let try_from = |from: String, code: Value| {
        let req = c.server.post("/api/auth/code/check").add_header("x-forwarded-for", from).json(&json!({ "code": code }));
        async move { req.await.status_code() }
    };
    for i in 0..10 {
        assert_eq!(try_from("198.51.100.1".into(), json!(format!("{i:012}"))).await, StatusCode::NOT_FOUND);
    }
    assert_eq!(try_from("198.51.100.1".into(), code.clone()).await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(try_from("198.51.100.2".into(), code.clone()).await, StatusCode::OK);
    // What isn't twelve digits is no guess, so it doesn't count for everyone.
    for i in 0..5 {
        assert_eq!(try_from(format!("192.0.2.{i}"), json!("12345")).await, StatusCode::NOT_FOUND);
    }
    // A few addresses guessing don't shut everyone else's codes off; thousands of guesses do.
    for i in 10..210 {
        assert_eq!(try_from(format!("203.0.113.{i}"), json!(format!("{i:012}"))).await, StatusCode::NOT_FOUND);
    }
    assert_eq!(try_from("198.51.100.3".into(), code.clone()).await, StatusCode::OK);
    for _ in 0..WRONG_PER_HOUR {
        c.state.limits.count("account-code:wrong", std::time::Duration::from_secs(3600));
    }
    assert_eq!(try_from("198.51.100.4".into(), code).await, StatusCode::TOO_MANY_REQUESTS);
}

/// A password someone changed themselves stays: a code an admin had made for them stops working.
#[tokio::test]
async fn changing_your_password_ends_an_open_reset_code() {
    let c = community().await;
    let reset = c.reset_code(&c.admin.1, &c.member.0).await.1["code"].clone();
    let other = c.reset_code(&c.owner, &c.admin.0).await.1["code"].clone();
    let change = with(new_password("my own"), &[("oldAuthKey", json!(auth_key("mia")))]);
    assert_eq!(c.post("/api/auth/password/change", Some(&c.member.1), change).await.0, StatusCode::OK);
    assert_eq!(reason(&c.reset(&reset, "theirs").await), (StatusCode::NOT_FOUND, "invalid"));
    assert!(c.signs_in("mia", "my own").await);
    assert_eq!(c.check(&other).await.0, StatusCode::OK);
}

/// Signing in with the old password while a code sets a new one: no session of the old one is left.
#[tokio::test]
async fn no_session_outlives_the_password_it_was_started_with() {
    for round in 0..12 {
        let c = community().await;
        let code = c.reset_code(&c.owner, &c.member.0).await.1["code"].clone();
        let old = json!({ "login": "mia", "authKey": auth_key("mia") });
        let sign_in = || c.post("/api/auth/password/login", None, old.clone());
        let (a, b, reset, d, e) = tokio::join!(sign_in(), sign_in(), c.reset(&code, "a new one"), sign_in(), sign_in());
        assert_eq!(reset.0, StatusCode::OK);
        for (status, answer) in [a, b, d, e] {
            assert!(status == StatusCode::OK || status == StatusCode::UNAUTHORIZED, "round {round}: {status}");
            if let Some(token) = answer["token"].as_str() {
                assert!(!c.alive(token).await, "round {round}");
            }
        }
        assert!(c.alive(reset.1["token"].as_str().unwrap()).await);
    }
}

/// An admin can't take away the codes that would get the owner, or another admin, back in.
#[tokio::test]
async fn admins_cancel_only_codes_they_could_have_made() {
    let c = community().await;
    let (own, name) = account_codes::for_username(&mut c.pool.acquire().await.unwrap(), "OLIVIA").await.unwrap().unwrap();
    assert_eq!(name, "olivia");
    let second = user_with_password(&c.pool, "ada").await;
    add_member(&c.pool, &second.0, &c.id, "admin").await;
    let adas = c.reset_code(&c.owner, &second.0).await.1;
    let mias = c.reset_code(&c.owner, &c.member.0).await.1;
    let may = |list: Value, id: Value| list.as_array().unwrap().iter().find(|l| l["id"] == id).unwrap()["mayCancel"].clone();
    for (id, admin_may) in [(json!(own.id), false), (adas["id"].clone(), false), (mias["id"].clone(), true)] {
        assert_eq!(may(c.list(&c.admin.1).await.1, id.clone()), json!(admin_may));
        assert_eq!(may(c.list(&c.owner).await.1, id.clone()), json!(true));
        let expected = if admin_may { StatusCode::NO_CONTENT } else { StatusCode::FORBIDDEN };
        assert_eq!(c.cancel(&c.admin.1, &id).await, expected);
    }
    assert_eq!(c.check(&json!(own.digits)).await.0, StatusCode::OK);
    assert_eq!(c.cancel(&c.owner, &json!(own.id)).await, StatusCode::NO_CONTENT);
    assert_eq!(c.cancel(&c.owner, &adas["id"]).await, StatusCode::NO_CONTENT);
}

/// Names that differ only in their letters' case are one name to the database as well.
#[tokio::test]
async fn the_database_keeps_one_of_a_name() {
    let c = community().await;
    let taken = sqlx::query(r#"UPDATE "user" SET username = 'Adam' WHERE username = 'mia'"#).execute(&c.pool).await.unwrap_err();
    assert!(taken.as_database_error().unwrap().is_unique_violation());
}

/// Before anyone is here, the server's own code makes the owner, who founds the community.
#[tokio::test]
async fn the_servers_first_code_makes_its_owner() {
    let (server, pool) = common::setup().await;
    let first = |pool: SqlitePool| async move { account_codes::first(&mut pool.acquire().await.unwrap()).await.unwrap() };
    let (old, _) = first(pool.clone()).await.unwrap();
    let (made, what) = first(pool.clone()).await.unwrap();
    assert_eq!(what, First::Found);
    let join = |code: String, name: &'static str| {
        server.post("/api/auth/code/join").json(&with(new_password("p"), &[("code", json!(code)), ("username", json!(name))]))
    };
    // Each start's code replaces the last one's.
    join(old.digits, "early").await.assert_status(StatusCode::NOT_FOUND);
    let res = join(made.digits, "olivia").await;
    res.assert_status_ok();
    let token = res.json::<Value>()["token"].as_str().unwrap().to_string();
    let servers: Value = server.get("/api/servers").authorization_bearer(&token).await.json();
    assert_eq!((servers.as_array().unwrap().len(), &servers[0]["role"]), (1, &json!("owner")));
    let channels: Vec<String> = sqlx::query_scalar("SELECT name FROM channels ORDER BY position").fetch_all(&pool).await.unwrap();
    assert_eq!(channels, ["general", "Lobby"]);
    // From then on there is a way in, and no code in the log.
    assert!(first(pool.clone()).await.is_none());
}

/// A database from before accounts had passwords here: its owner gets a code for theirs.
#[tokio::test]
async fn an_older_databases_owner_gets_a_code_for_their_password() {
    let (server, pool) = common::setup().await;
    let (owner_id, _) = common::create_test_user(&pool, "olivia").await;
    create_test_server(&pool, &owner_id, "Test Server").await;
    let (made, what) = account_codes::first(&mut pool.acquire().await.unwrap()).await.unwrap().unwrap();
    assert_eq!(what, First::Owner("olivia".into()));
    let res = server.post("/api/auth/code/reset").json(&with(new_password("p"), &[("code", json!(made.digits))])).await;
    res.assert_status_ok();
    assert_eq!(res.json::<Value>()["user"]["id"], json!(owner_id));
}

/// `flux-server password-code <username>`: the owner's way back in.
#[tokio::test]
async fn whoever_runs_the_server_can_reset_anyone() {
    let c = community().await;
    let make = |name: &'static str| {
        let pool = c.pool.clone();
        async move { account_codes::for_username(&mut pool.acquire().await.unwrap(), name).await.unwrap() }
    };
    assert!(make("nobody").await.is_none());
    let (made, name) = make(" Olivia ").await.unwrap();
    assert_eq!(name, "olivia");
    assert_eq!(c.reset(&json!(made.digits), "a new one").await.0, StatusCode::OK);
    assert!(c.signs_in("olivia", "a new one").await && !c.alive(&c.owner).await);
}
