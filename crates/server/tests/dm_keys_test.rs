//! DM keys (docs/E2EE.md, "Direct messages"): the public key history, key backups, the
//! computers' last-seen times, re-shared conversation keys and the gateway events they cause.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::ws_helpers::{
    drain_messages, send_json, start_server, start_server_with, ws_connect, WsStream,
};
use flux_server::config::Config;
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

/// The key names these tests use, each a different valid key (common::public_key).
const NAMES: &[&str] = &[
    "a1", "a2", "account", "k", "k1", "k2", "k3", "k-other", "old-install-key", "alice-key",
    "bob-key", "b1", "intruder",
];

/// The key a test calls `name`; anything else (a malformed key) as it is.
fn k(name: &str) -> String {
    NAMES
        .iter()
        .position(|n| *n == name)
        .map_or_else(|| name.to_string(), |i| common::public_key(i as u64))
}

/// The name of a key `k` made.
fn name(key: &Value) -> String {
    let key = key.as_str().unwrap_or_default();
    NAMES
        .iter()
        .find(|n| k(n) == key)
        .map_or_else(|| key.to_string(), |n| n.to_string())
}

async fn put_public_key(server: &TestServer, token: &str, key: &str) -> StatusCode {
    server
        .put("/api/users/me/public-key")
        .authorization_bearer(token)
        .json(&json!({ "publicKey": k(key) }))
        .await
        .status_code()
}

async fn public_keys(server: &TestServer, token: &str, user_id: &str) -> Value {
    server
        .get(&format!("/api/users/{user_id}/public-keys"))
        .authorization_bearer(token)
        .await
        .json()
}

fn history(keys: &Value) -> Vec<String> {
    let mut out: Vec<String> = keys["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|key| name(&key["publicKey"]))
        .collect();
    out.sort_unstable();
    out
}

fn backup(expected: i64, key: &str) -> Value {
    common::as_computer(json!({
        "expectedVersion": expected,
        "publicKey": k(key),
        "sealedKey": "c2VhbGVk",
        "deviceKeys": { "device-1-0000000": "d3JhcHBlZA==" },
        "data": format!("ring-for-{key}"),
        "pastPublicKeys": [],
    }))
}

/// A grant for the DM key change `body` is; test deployments hand one out without the password. Key
/// changes need one (tests/reauth_test.rs); these tests are about the rest, so every write
/// carries one (none for a body that isn't valid).
async fn grant(server: &TestServer, token: &str, body: &Value) -> String {
    let body: Value = server
        .post("/api/auth/test-reauth")
        .authorization_bearer(token)
        .json(&common::binding_for(body))
        .await
        .json();
    body["grant"].as_str().unwrap_or_default().to_string()
}

async fn put_backup(server: &TestServer, token: &str, body: &Value) -> (StatusCode, Value) {
    common::bind(server, token, body).await;
    let grant = grant(server, token, body).await;
    let res = server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(token)
        .add_header("x-flux-reauth", grant)
        .json(body)
        .await;
    (res.status_code(), res.json())
}

#[tokio::test]
async fn every_uploaded_public_key_is_kept() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;

    // Alice's two computers take turns, as 0.6 apps do on every start.
    for key in ["a1", "a2", "a1", "a2"] {
        assert_eq!(put_public_key(&server, &alice, key).await, StatusCode::NO_CONTENT);
    }
    let keys = public_keys(&server, &bob, &alice_id).await;
    assert_eq!(name(&keys["current"]), "a2");
    assert_eq!(keys["setUp"], false);
    assert_eq!(history(&keys), ["a1", "a2"]);
    // The old route still answers with the current key only.
    let current: Value = server
        .get(&format!("/api/users/{alice_id}/public-key"))
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(name(&current["publicKey"]), "a2");

    let res = server
        .get("/api/users/nobody/public-keys")
        .authorization_bearer(&bob)
        .await;
    res.assert_status(StatusCode::NOT_FOUND);
    for bad in ["", &"k".repeat(2000)] {
        assert_eq!(put_public_key(&server, &alice, bad).await, StatusCode::BAD_REQUEST);
    }
}

/// The key each user had when the server was updated goes into the history once.
#[tokio::test]
async fn the_key_each_user_has_is_kept_on_upgrade() {
    let pool = common::setup_test_db().await;
    let (alice_id, _) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    common::create_test_user(&pool, "carol").await;
    for (id, key) in [(&alice_id, "alice-key"), (&bob_id, "bob-key")] {
        sqlx::query(r#"UPDATE "user" SET public_key = ? WHERE id = ?"#)
            .bind(key)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }
    // A database from before the history: it has had the first repair only.
    sqlx::query("PRAGMA user_version = 1")
        .execute(&pool)
        .await
        .unwrap();

    flux_server::db::migrate(&pool).await.unwrap();
    let kept: Vec<(String, String)> =
        sqlx::query_as("SELECT user_id, public_key FROM dm_public_keys ORDER BY public_key")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        kept,
        [(alice_id.clone(), "alice-key".into()), (bob_id, "bob-key".into())]
    );
    // Once: a later start doesn't bring back a key that is gone from "user".
    sqlx::query("DELETE FROM dm_public_keys")
        .execute(&pool)
        .await
        .unwrap();
    flux_server::db::migrate(&pool).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM dm_public_keys")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn a_set_up_account_keeps_its_key_against_0_6_uploads() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(put_public_key(&server, &alice, "a1").await, StatusCode::NO_CONTENT);

    let (status, _) = put_backup(&server, &alice, &backup(0, "account")).await;
    assert_eq!(status, StatusCode::OK);
    // A 0.6 computer of hers starts: refused, and its key isn't recorded either: once she is
    // set up, keys others read with come only from her backups.
    assert_eq!(put_public_key(&server, &alice, "a2").await, StatusCode::CONFLICT);
    let keys = public_keys(&server, &bob, &alice_id).await;
    assert_eq!(name(&keys["current"]), "account");
    assert_eq!(keys["setUp"], true);
    assert_eq!(history(&keys), ["a1", "account"]);
    let current: Value = server
        .get(&format!("/api/users/{alice_id}/public-key"))
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(name(&current["publicKey"]), "account");
}

#[tokio::test]
async fn a_backup_is_written_only_over_the_version_its_writer_read() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let latest = |token: String| {
        let server = &server;
        async move {
            server
                .get("/api/users/me/dm-key-backup")
                .authorization_bearer(&token)
                .await
                .json::<Value>()["backup"]
                .clone()
        }
    };
    assert_eq!(latest(alice.clone()).await, Value::Null);

    let (status, body) = put_backup(&server, &alice, &backup(0, "k1")).await;
    assert_eq!((status, body["version"].as_i64()), (StatusCode::OK, Some(1)));
    // Another computer read version 0 too: refused, told the latest.
    let (status, body) = put_backup(&server, &alice, &backup(0, "k-other")).await;
    assert_eq!((status, body["version"].as_i64()), (StatusCode::CONFLICT, Some(1)));
    // A new key (here starting over, approved).
    let mut next = backup(1, "k2");
    next["pastPublicKeys"] = json!([k("k1"), k("old-install-key")]);
    next["signOutOthers"] = json!(true);
    let (status, body) = put_backup(&server, &alice, &next).await;
    assert_eq!((status, body["version"].as_i64()), (StatusCode::OK, Some(2)));
    let (status, _) = put_backup(&server, &alice, &backup(1, "k3")).await;
    assert_eq!(status, StatusCode::CONFLICT);

    let now = latest(alice.clone()).await;
    assert_eq!(now["version"], 2);
    assert_eq!(name(&now["publicKey"]), "k2");
    assert_eq!(now["data"], "ring-for-k2");
    assert_eq!(now["sealedKey"], "c2VhbGVk");
    assert_eq!(now["deviceKeys"], json!({ "device-1-0000000": "d3JhcHBlZA==" }));
    let first: Value = server
        .get("/api/users/me/dm-key-backup?version=1")
        .authorization_bearer(&alice)
        .await
        .json();
    assert_eq!(first["backup"]["data"], "ring-for-k1");
    server
        .get("/api/users/me/dm-key-backup?version=9")
        .authorization_bearer(&alice)
        .await
        .assert_status(StatusCode::NOT_FOUND);
    let versions: Value = server
        .get("/api/users/me/dm-key-backups")
        .authorization_bearer(&alice)
        .await
        .json();
    let numbers: Vec<i64> = versions["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["version"].as_i64().unwrap())
        .collect();
    assert_eq!(numbers, [2, 1]);

    let keys = public_keys(&server, &bob, &alice_id).await;
    assert_eq!(name(&keys["current"]), "k2");
    assert_eq!(history(&keys), ["k1", "k2", "old-install-key"]);
}

#[tokio::test]
async fn only_the_owner_reads_and_writes_their_backup() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    put_backup(&server, &alice, &backup(0, "alice-key")).await;

    // Bob sees only his own (none), and his first write starts his own versions.
    let bobs: Value = server
        .get("/api/users/me/dm-key-backup")
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(bobs["backup"], Value::Null);
    let (status, body) = put_backup(&server, &bob, &backup(0, "bob-key")).await;
    assert_eq!((status, body["version"].as_i64()), (StatusCode::OK, Some(1)));
    let versions: Value = server
        .get("/api/users/me/dm-key-backups")
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(versions["versions"].as_array().unwrap().len(), 1);
    // There is no way to name someone else's backup.
    for path in [
        format!("/api/users/{alice_id}/dm-key-backup"),
        format!("/api/users/{alice_id}/dm-key-backups"),
    ] {
        let res = server.get(&path).authorization_bearer(&bob).await;
        assert_ne!(res.status_code(), StatusCode::OK, "{path}");
        assert!(!res.text().contains("ring-for-alice-key"));
    }
    let alices: Value = server
        .get("/api/users/me/dm-key-backup")
        .authorization_bearer(&alice)
        .await
        .json();
    assert_eq!(alices["backup"]["data"], "ring-for-alice-key");
    // Signed out, nothing.
    server
        .get("/api/users/me/dm-key-backup")
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    let res = server
        .put("/api/users/me/dm-key-backup")
        .json(&backup(1, "intruder"))
        .await;
    res.assert_status(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_malformed_backup_is_refused() {
    let (server, pool) = common::setup().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let mut cases = Vec::new();
    for (field, value) in [
        ("data", json!("")),
        ("sealedKey", json!("")),
        ("publicKey", json!("")),
        ("expectedVersion", json!(-1)),
        ("deviceKeys", json!({ "not a device id!": "x" })),
        ("deviceKeys", json!({ "device-1-0000000": 5 })),
        ("pastPublicKeys", json!([""])),
    ] {
        let mut body = backup(0, "k");
        body[field] = value;
        cases.push(body);
    }
    let mut many = backup(0, "k");
    many["deviceKeys"] = (0..65).map(|i| (format!("d{i:015}"), json!("x"))).collect();
    cases.push(many);
    for body in cases {
        let (status, _) = put_backup(&server, &alice, &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let (status, _) = put_backup(&server, &alice, &backup(0, "k")).await;
    assert_eq!(status, StatusCode::OK);
}

async fn dm_between(pool: &sqlx::SqlitePool, a: &str, b: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')")
        .bind(&id)
        .bind(a.min(b))
        .bind(a.max(b))
        .execute(pool)
        .await
        .unwrap();
    id
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["type"] == kind).collect()
}

async fn rest_put_backup(base: &str, token: &str, body: &Value) -> reqwest::StatusCode {
    let client = reqwest::Client::new();
    if let Some(writer) = body["writer"].as_str() {
        let _ = client
            .put(format!("{base}/api/users/me/dm-devices/{writer}"))
            .bearer_auth(token)
            .send()
            .await;
    }
    let grant: Value = client
        .post(format!("{base}/api/auth/test-reauth"))
        .bearer_auth(token)
        .json(&common::binding_for(body))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    client
        .put(format!("{base}/api/users/me/dm-key-backup"))
        .bearer_auth(token)
        .header("x-flux-reauth", grant["grant"].as_str().unwrap_or_default())
        .json(body)
        .send()
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn key_changes_reach_the_people_who_need_them() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let (_, carol) = common::create_test_user(&pool, "carol").await;
    dm_between(&pool, &alice_id, &bob_id).await;
    let mut alice1 = ws_connect(&base, &alice).await;
    let mut alice2 = ws_connect(&base, &alice).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    let mut carol_ws = ws_connect(&base, &carol).await;
    let all = [&mut alice1, &mut alice2, &mut bob_ws, &mut carol_ws];
    for ws in all {
        drain_messages(ws).await;
    }
    let client = reqwest::Client::new();
    let upload = |key: &'static str| {
        client
            .put(format!("{base}/api/users/me/public-key"))
            .bearer_auth(&alice)
            .json(&json!({ "publicKey": k(key) }))
            .send()
    };

    // A 0.6 start that changes her current key, then one that doesn't.
    assert_eq!(upload("a1").await.unwrap().status(), 204);
    let events = drain_messages(&mut bob_ws).await;
    assert_eq!(
        of_type(&events, "dm_key_changed"),
        [&json!({ "type": "dm_key_changed", "userId": alice_id })]
    );
    assert_eq!(upload("a1").await.unwrap().status(), 204);
    assert!(drain_messages(&mut bob_ws).await.is_empty());
    assert!(drain_messages(&mut carol_ws).await.is_empty());

    assert_eq!(rest_put_backup(&base, &alice, &backup(0, "k1")).await, 200);
    for ws in [&mut alice1, &mut alice2] {
        let events = drain_messages(ws).await;
        assert_eq!(
            of_type(&events, "dm_key_backup_changed"),
            [&json!({ "type": "dm_key_backup_changed", "version": 1 })]
        );
        assert!(of_type(&events, "dm_key_changed").is_empty());
    }
    let events = drain_messages(&mut bob_ws).await;
    assert_eq!(
        of_type(&events, "dm_key_changed"),
        [&json!({ "type": "dm_key_changed", "userId": alice_id })]
    );
    assert!(of_type(&events, "dm_key_backup_changed").is_empty());
    assert!(drain_messages(&mut carol_ws).await.is_empty());
    // A 0.6 start after setup changes nothing for anyone.
    assert_eq!(upload("a2").await.unwrap().status(), 409);
    assert!(drain_messages(&mut bob_ws).await.is_empty());

    // A new version with the same key (another computer merged in): no key change.
    assert_eq!(rest_put_backup(&base, &alice, &backup(1, "k1")).await, 200);
    assert_eq!(of_type(&drain_messages(&mut alice1).await, "dm_key_backup_changed").len(), 1);
    assert!(drain_messages(&mut bob_ws).await.is_empty());

    // Bob's first backup keeps the key he had, and is still announced: from now on his key is
    // one worth watching.
    let bob_upload = reqwest::Client::new()
        .put(format!("{base}/api/users/me/public-key"))
        .bearer_auth(&bob)
        .json(&json!({ "publicKey": k("b1") }))
        .send()
        .await
        .unwrap();
    assert_eq!(bob_upload.status(), 204);
    drain_messages(&mut alice1).await;
    assert_eq!(rest_put_backup(&base, &bob, &backup(0, "b1")).await, 200);
    let events = drain_messages(&mut alice1).await;
    assert_eq!(
        of_type(&events, "dm_key_changed"),
        [&json!({ "type": "dm_key_changed", "userId": bob_id })]
    );
}

/// Once an account has set up its DM keys, only a session that is one of its computers, sealed in
/// the latest version, sends DMs: not a 0.6 app's (nobody can open what it seals), and not a
/// fresh sign-in on a computer that was removed (it holds the account's old key, which the
/// people it talks to would read as the account's). Before setup, anything goes, as in 0.6.
#[tokio::test]
async fn once_set_up_only_a_sealed_computer_sends_dms() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let mac = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    send_json(&mut bob_ws, &json!({ "type": "join_dm", "dmChannelId": dm })).await;
    drain_messages(&mut bob_ws).await;
    let mut alice_06 = ws_connect(&base, &alice).await;
    let send = |text: &'static str| json!({ "type": "send_dm", "dmChannelId": dm, "ciphertext": text, "mlsEpoch": 1 });

    send_json(&mut alice_06, &send("before-setup")).await;
    for (token, device) in [(&mac, "mac-000000000000"), (&laptop, "laptop-000000000")] {
        let touched = reqwest::Client::new()
            .put(format!("{base}/api/users/me/dm-devices/{device}"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(touched, 204);
    }
    // The account sets up from the Mac; the laptop's session says it is a computer, but no
    // version seals the backup key for it (as a removed computer signed in again).
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    first["deviceKeys"] = json!({ "mac-000000000000": "d3JhcHBlZA==" });
    assert_eq!(rest_put_backup(&base, &mac, &first).await, 200);
    let mut mac_ws = ws_connect(&base, &mac).await;
    let mut laptop_ws = ws_connect(&base, &laptop).await;
    send_json(&mut alice_06, &send("sealed-by-0.6")).await;
    send_json(&mut laptop_ws, &send("from-a-computer-not-sealed")).await;
    send_json(&mut mac_ws, &send("from-a-computer")).await;

    let events = drain_messages(&mut bob_ws).await;
    let delivered: Vec<Value> = of_type(&events, "dm_message")
        .iter()
        .map(|e| e["message"]["ciphertext"].clone())
        .collect();
    assert_eq!(delivered, [json!("before-setup"), json!("from-a-computer")]);
    let stored: Vec<String> = sqlx::query_scalar("SELECT ciphertext FROM dm_messages ORDER BY created_at")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(stored, ["before-setup", "from-a-computer"]);
}

/// A DM the server drops (the session isn't one of the computers the latest version seals) is
/// answered, naming the message by the id the app chose, so the app says it wasn't sent. One it
/// stores isn't.
#[tokio::test]
async fn a_dropped_dm_is_answered_with_an_error_naming_it() {
    let (base, pool) = start_server().await;
    let (alice_id, _) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let mac = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    for (token, device) in [(&mac, "mac-000000000000"), (&laptop, "laptop-000000000")] {
        let touched = reqwest::Client::new()
            .put(format!("{base}/api/users/me/dm-devices/{device}"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(touched, 204);
    }
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    first["deviceKeys"] = json!({ "mac-000000000000": "d3JhcHBlZA==" });
    assert_eq!(rest_put_backup(&base, &mac, &first).await, 200);
    let mut mac_ws = ws_connect(&base, &mac).await;
    let mut laptop_ws = ws_connect(&base, &laptop).await;
    let send = |id: &'static str| json!({ "type": "send_dm", "dmChannelId": dm, "ciphertext": "c2VhbGVk", "mlsEpoch": 1, "id": id });
    let dropped = "0b7f3c1e-2f4a-4c55-9e8a-6a0d3b1c2e4f";
    send_json(&mut laptop_ws, &send(dropped)).await;
    send_json(&mut mac_ws, &send("5d2a9c3e-8b1f-4e6a-a7c0-1f2e3d4c5b6a")).await;

    let answers = drain_messages(&mut laptop_ws).await;
    let errors = of_type(&answers, "error");
    assert_eq!(errors.len(), 1, "{answers:?}");
    assert_eq!(errors[0]["nonce"], json!(dropped));
    assert!(errors[0]["message"].as_str().is_some_and(|m| m.starts_with("Not sent")));
    assert!(of_type(&drain_messages(&mut mac_ws).await, "error").is_empty());
    let stored: Vec<String> = sqlx::query_scalar("SELECT id FROM dm_messages").fetch_all(&pool).await.unwrap();
    assert_eq!(stored, ["5d2a9c3e-8b1f-4e6a-a7c0-1f2e3d4c5b6a"]);
}

/// Re-shared keys open earlier messages, so once the account set up only one of its computers
/// shares them, as only one sends DMs: not an old app, nor a session of a computer no version seals.
#[tokio::test]
async fn once_set_up_only_a_sealed_computer_shares_keys() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, _) = common::create_test_user(&pool, "bob").await;
    let mac = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    let client = reqwest::Client::new();
    let share = |token: String| {
        client
            .post(format!("{base}/api/dms/{dm}/key-shares"))
            .bearer_auth(token)
            .json(&json!({ "data": "sealed-keys" }))
            .send()
    };
    assert_eq!(share(alice.clone()).await.unwrap().status(), 204);
    for (token, device) in [(&mac, "mac-000000000000"), (&laptop, "laptop-000000000")] {
        let touched = client.put(format!("{base}/api/users/me/dm-devices/{device}")).bearer_auth(token).send().await.unwrap();
        assert_eq!(touched.status(), 204);
    }
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    first["deviceKeys"] = json!({ "mac-000000000000": "d3JhcHBlZA==" });
    assert_eq!(rest_put_backup(&base, &mac, &first).await, 200);
    assert_eq!(share(alice.clone()).await.unwrap().status(), 403);
    assert_eq!(share(laptop.clone()).await.unwrap().status(), 403);
    assert_eq!(share(mac.clone()).await.unwrap().status(), 204);
}

/// Each key share costs the other person's app some work, so one person may send only a few a
/// minute in a conversation; other conversations and other people aren't held back.
#[tokio::test]
async fn key_shares_are_limited_per_person_and_conversation() {
    let pool = common::setup_test_db().await;
    let config = Config {
        dm_shares_per_minute: Config::default().dm_shares_per_minute,
        ..common::test_config()
    };
    let server = common::serve(pool.clone(), config);
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let (carol_id, _) = common::create_test_user(&pool, "carol").await;
    let with_bob = dm_between(&pool, &alice_id, &bob_id).await;
    let with_carol = dm_between(&pool, &alice_id, &carol_id).await;
    let share = |token: &str, dm: &str| {
        server
            .post(&format!("/api/dms/{dm}/key-shares"))
            .authorization_bearer(token)
            .json(&json!({ "data": "sealed-keys" }))
    };
    for _ in 0..6 {
        assert_eq!(share(&alice, &with_bob).await.status_code(), StatusCode::NO_CONTENT);
    }
    assert_eq!(share(&alice, &with_bob).await.status_code(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(share(&alice, &with_carol).await.status_code(), StatusCode::NO_CONTENT);
    assert_eq!(share(&bob, &with_bob).await.status_code(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn re_shared_keys_reach_only_the_other_person() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let (_, carol) = common::create_test_user(&pool, "carol").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    let mut alice_ws = ws_connect(&base, &alice).await;
    let mut carol_ws = ws_connect(&base, &carol).await;
    drain_messages(&mut alice_ws).await;
    drain_messages(&mut carol_ws).await;
    let client = reqwest::Client::new();
    let shares = format!("{base}/api/dms/{dm}/key-shares");
    let post = |token: &str| {
        client
            .post(&shares)
            .bearer_auth(token)
            .json(&json!({ "data": "sealed-keys" }))
            .send()
    };
    let list = |token: &str| client.get(&shares).bearer_auth(token).send();

    assert_eq!(post(&bob).await.unwrap().status(), 204);
    let events = drain_messages(&mut alice_ws).await;
    assert_eq!(
        of_type(&events, "dm_key_share"),
        [&json!({ "type": "dm_key_share", "dmChannelId": dm })]
    );
    let for_alice: Value = list(&alice).await.unwrap().json().await.unwrap();
    let items = for_alice["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["senderId"], bob_id.as_str());
    assert_eq!(items[0]["data"], "sealed-keys");
    // Bob's own share isn't for him; Carol is not in the DM.
    let for_bob: Value = list(&bob).await.unwrap().json().await.unwrap();
    assert!(for_bob["items"].as_array().unwrap().is_empty());
    assert_eq!(post(&carol).await.unwrap().status(), 403);
    assert_eq!(list(&carol).await.unwrap().status(), 403);
    assert!(drain_messages(&mut carol_ws).await.is_empty());
}

#[tokio::test]
async fn computers_are_seen_per_account() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let windows = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let list = |token: String| {
        let server = &server;
        async move {
            server
                .get("/api/users/me/dm-devices")
                .authorization_bearer(&token)
                .await
                .json::<Value>()
        }
    };
    // The apps make ids as base64url. Each computer signs in with a session of its own.
    for (id, session) in [("mac-1-0000000000", &alice), ("win_dows-2-00000", &windows), ("mac-1-0000000000", &alice)] {
        server
            .put(&format!("/api/users/me/dm-devices/{id}"))
            .authorization_bearer(session)
            .await
            .assert_status(StatusCode::NO_CONTENT);
    }
    server
        .put("/api/users/me/dm-devices/bad%20id")
        .authorization_bearer(&alice)
        .await
        .assert_status(StatusCode::BAD_REQUEST);
    let ids = |list: &Value| {
        let mut ids: Vec<String> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    assert_eq!(ids(&list(alice.clone()).await), ["mac-1-0000000000", "win_dows-2-00000"]);
    assert!(ids(&list(bob).await).is_empty());
    // Nothing forgets a computer: removing one is a key backup version that names it.
    server
        .delete("/api/users/me/dm-devices/mac-1-0000000000")
        .authorization_bearer(&alice)
        .await
        .assert_status(StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(ids(&list(alice).await), ["mac-1-0000000000", "win_dows-2-00000"]);
}

/// A computer's signing key, made from `seed`, as the apps send keys (base64 of a JWK).
fn signing_key(seed: u8) -> (p256::ecdsa::SigningKey, String) {
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use base64::Engine;
    let key = p256::ecdsa::SigningKey::from_bytes(&[seed; 32].into()).unwrap();
    let point = key.verifying_key().to_encoded_point(false);
    let jwk = json!({
        "kty": "EC", "crv": "P-256",
        "x": URL_SAFE_NO_PAD.encode(point.x().unwrap()), "y": URL_SAFE_NO_PAD.encode(point.y().unwrap()),
    });
    (key, STANDARD.encode(jwk.to_string()))
}

/// The computer's claim that the session `token` is it: its key and its signature over the session.
fn claim(key: &(p256::ecdsa::SigningKey, String), user_id: &str, device_id: &str, token: &str) -> Value {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use p256::ecdsa::signature::Signer;
    use sha2::{Digest, Sha256};
    let session = STANDARD.encode(Sha256::digest(token.as_bytes()));
    let statement = json!(["flux-dm-session-v1", user_id, device_id, session]).to_string();
    let signature: p256::ecdsa::Signature = key.0.sign(statement.as_bytes());
    json!({ "signingKey": key.1, "proof": STANDARD.encode(signature.to_bytes()) })
}

/// A session says which computer it is by signing it with the computer's signing key. The first
/// to claim an id gives the key; any other session of the account must prove it holds it, so a
/// stolen or 0.6 session can't say it is one of the account's computers.
#[tokio::test]
async fn a_session_is_a_computer_only_if_it_holds_the_computers_key() {
    let (server, pool) = common::setup().await;
    let (alice_id, first) = common::create_test_user(&pool, "alice").await;
    let again = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let stolen = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let mac = signing_key(7);
    let thief = signing_key(9);
    let touch = |token: &str, body: Value| {
        server
            .put("/api/users/me/dm-devices/mac-1-0000000000")
            .authorization_bearer(token)
            .json(&body)
    };
    assert_eq!(touch(&first, claim(&mac, &alice_id, "mac-1-0000000000", &first)).await.status_code(), StatusCode::NO_CONTENT);
    // The Mac signed in again: its new session proves it.
    assert_eq!(touch(&again, claim(&mac, &alice_id, "mac-1-0000000000", &again)).await.status_code(), StatusCode::NO_CONTENT);
    // Another session can't: not with nothing, not with the Mac's claim for another session,
    // not with a key of its own.
    for body in [
        json!({}),
        claim(&mac, &alice_id, "mac-1-0000000000", &first),
        claim(&thief, &alice_id, "mac-1-0000000000", &stolen),
    ] {
        assert_eq!(touch(&stolen, body).await.status_code(), StatusCode::CONFLICT);
    }
    // A claim whose signature isn't the key's is no claim, even for a new id.
    let mut forged = claim(&thief, &alice_id, "thief-1-00000000", &stolen);
    forged["signingKey"] = json!(mac.1);
    let status = server
        .put("/api/users/me/dm-devices/thief-1-00000000")
        .authorization_bearer(&stolen)
        .json(&forged)
        .await
        .status_code();
    assert_eq!(status, StatusCode::CONFLICT);
}

/// Once set up, a version that keeps the key adds nothing new to the history: keys others read
/// with come from the first backup and approved changes only, so a stolen session token can't
/// slip one in that would open forged messages.
#[tokio::test]
async fn a_version_that_keeps_the_key_adds_no_keys_to_the_history() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    assert_eq!(put_public_key(&server, &alice, "a1").await, StatusCode::NO_CONTENT);
    let mut first = backup(0, "account");
    first["pastPublicKeys"] = json!([k("a1"), k("old-install-key")]);
    assert_eq!(put_backup(&server, &alice, &first).await.0, StatusCode::OK);
    // No approval needed for the same key, and none given.
    let mut same = backup(1, "account");
    same["pastPublicKeys"] = json!([k("a1"), k("intruder")]);
    server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(&alice)
        .json(&same)
        .await
        .assert_status_ok();
    assert_eq!(
        history(&public_keys(&server, &bob, &alice_id).await),
        ["a1", "account", "old-install-key"]
    );
}

/// Each version names the computer that wrote it and carries its signature, for the apps to check.
#[tokio::test]
async fn a_version_carries_who_wrote_it() {
    let (server, pool) = common::setup().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let mut signed = backup(0, "k1");
    signed["writer"] = json!("device-1-0000000");
    signed["signature"] = json!("c2lnbmVk");
    assert_eq!(put_backup(&server, &alice, &signed).await.0, StatusCode::OK);
    let latest: Value = server
        .get("/api/users/me/dm-key-backup")
        .authorization_bearer(&alice)
        .await
        .json();
    assert_eq!(latest["backup"]["writer"], "device-1-0000000");
    assert_eq!(latest["backup"]["signature"], "c2lnbmVk");
    for (field, value) in [
        ("writer", json!("not a device id!")),
        ("signature", json!("s".repeat(300))),
        ("removeDevices", json!(["bad id!"])),
    ] {
        let mut bad = backup(1, "k1");
        bad[field] = value;
        assert_eq!(put_backup(&server, &alice, &bad).await.0, StatusCode::BAD_REQUEST, "{field}");
    }
}

/// A computer's id is exactly 16 characters of base64url, as both apps make it (12 random bytes):
/// never a name an app's lookups could take for something of their own (`constructor`,
/// `__proto__`), so the desktop and the phone read every version the same way. Not as the computer
/// a session is, nor as one a version seals, writes, or removes.
#[tokio::test]
async fn a_computer_id_is_sixteen_characters_of_base64url() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let not_ids = [
        "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "hXVd5kcwDxMbTNm", "hXVd5kcwDxMbTNmPx",
        "hXVd5kcwDxMbTN+P", "constructor00000=",
    ];
    for id in not_ids {
        let res = server.put(&format!("/api/users/me/dm-devices/{id}")).authorization_bearer(&alice).await;
        assert_eq!(res.status_code(), StatusCode::BAD_REQUEST, "{id}");
    }
    for id in not_ids {
        let mut sealed = backup(0, "k1");
        sealed["deviceKeys"] = json!({ id: "d3JhcHBlZA==" });
        let mut written = backup(0, "k1");
        written["writer"] = json!(id);
        let mut removing = backup(0, "k1");
        removing["removeDevices"] = json!([id]);
        for body in [sealed, written, removing] {
            assert_eq!(put_backup(&server, &alice, &body).await.0, StatusCode::BAD_REQUEST, "{body}");
        }
    }
    // As the apps make them (each computer is a session of its own).
    let pc = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    server
        .put("/api/users/me/dm-devices/hXVd5kcwDxMbTNmP")
        .authorization_bearer(&pc)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let mut first = backup(0, "k1");
    first["writer"] = json!("hXVd5kcwDxMbTNmP");
    first["deviceKeys"] = json!({ "hXVd5kcwDxMbTNmP": "d3JhcHBlZA==", "-_-_-_-_-_-_-_-_": "d3JhcHBlZA==" });
    assert_eq!(put_backup(&server, &pc, &first).await.0, StatusCode::OK);
}

/// Whether the server closed `ws` within a second.
async fn closed(ws: &mut WsStream) -> bool {
    loop {
        match tokio::time::timeout(Duration::from_secs(1), ws.next()).await {
            Err(_) => return false,
            Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => return true,
            Ok(Some(Ok(_))) => {}
        }
    }
}

/// A session is one computer. Removing the computer (an approved version with a new key that
/// names it) signs its sessions out and closes their connections, and no session can be that
/// computer again.
#[tokio::test]
async fn removing_a_computer_signs_it_out() {
    let (base, pool) = start_server().await;
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let client = reqwest::Client::new();
    let touch = |token: String, device: &'static str| {
        let request = client
            .put(format!("{base}/api/users/me/dm-devices/{device}"))
            .bearer_auth(token);
        async move { request.send().await.unwrap().status() }
    };
    let devices = |token: String| {
        let request = client
            .get(format!("{base}/api/users/me/dm-devices"))
            .bearer_auth(token);
        async move { request.send().await.unwrap().status() }
    };
    assert_eq!(touch(mac.clone(), "mac-000000000000").await, 204);
    assert_eq!(touch(laptop.clone(), "laptop-000000000").await, 204);
    assert_eq!(touch(mac.clone(), "laptop-000000000").await, 409);
    let mut laptop_ws = ws_connect(&base, &laptop).await;
    drain_messages(&mut laptop_ws).await;
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    assert_eq!(rest_put_backup(&base, &mac, &first).await, 200);
    // Only a version with a new key, approved, removes a computer.
    let mut keep = backup(1, "k1");
    keep["writer"] = json!("mac-000000000000");
    keep["removeDevices"] = json!(["laptop-000000000"]);
    assert_eq!(rest_put_backup(&base, &mac, &keep).await, 400);
    assert_eq!(devices(laptop.clone()).await, 200);

    let mut removal = backup(1, "k2");
    removal["writer"] = json!("mac-000000000000");
    removal["removeDevices"] = json!(["laptop-000000000"]);
    assert_eq!(rest_put_backup(&base, &mac, &removal).await, 200);
    assert_eq!(devices(laptop.clone()).await, 401);
    assert!(closed(&mut laptop_ws).await, "the laptop's connection stays open");
    assert_eq!(devices(mac.clone()).await, 200);
    // Signed in again, it can't be that computer; as a new one, it can.
    let again = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    assert_eq!(touch(again.clone(), "laptop-000000000").await, 410);
    assert_eq!(touch(again, "laptop-2-0000000").await, 204);
}

/// Starting over signs out every other session of the account, the lost computers' and those of
/// apps that never joined its keys (0.6 installs) alike, and closes their connections. Only an
/// approved version (a new key) does; the session starting over and other accounts stay.
#[tokio::test]
async fn starting_over_signs_out_every_other_session() {
    let (base, pool) = start_server().await;
    let (alice_id, laptop) = common::create_test_user(&pool, "alice").await;
    let mac = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let old_app = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let client = reqwest::Client::new();
    let status = |token: &str| {
        let request = client
            .get(format!("{base}/api/users/me/dm-devices"))
            .bearer_auth(token);
        async move { request.send().await.unwrap().status() }
    };
    let touched = client
        .put(format!("{base}/api/users/me/dm-devices/mac-000000000000"))
        .bearer_auth(&mac)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(touched, 204);
    assert_eq!(rest_put_backup(&base, &mac, &backup(0, "k1")).await, 200);
    let mut sockets = Vec::new();
    for token in [&mac, &old_app, &laptop] {
        let mut ws = ws_connect(&base, token).await;
        drain_messages(&mut ws).await;
        sockets.push(ws);
    }
    let [mac_ws, old_app_ws, laptop_ws] = &mut sockets[..] else {
        unreachable!()
    };

    // A version that keeps the key changes nothing approved: it signs nobody out.
    let mut keep = backup(1, "k1");
    keep["signOutOthers"] = json!(true);
    assert_eq!(rest_put_backup(&base, &laptop, &keep).await, 400);
    assert_eq!(status(&mac).await, 200);
    assert_eq!(status(&old_app).await, 200);

    let mut start_over = backup(1, "k2");
    start_over["signOutOthers"] = json!(true);
    assert_eq!(rest_put_backup(&base, &laptop, &start_over).await, 200);
    assert_eq!(status(&mac).await, 401);
    assert_eq!(status(&old_app).await, 401);
    assert!(closed(mac_ws).await, "the lost computer's connection stays open");
    assert!(closed(old_app_ws).await, "the old app's connection stays open");
    assert_eq!(status(&laptop).await, 200);
    assert!(!closed(laptop_ws).await, "the computer starting over was disconnected");
    assert_eq!(status(&bob).await, 200);
    let left: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "session" WHERE userId = ?"#)
        .bind(&alice_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 1);
}

/// Each of the account's computers keeps its newest version, however many another writes after
/// it (a stolen computer still in the account, writing in a flood).
#[tokio::test]
async fn each_computers_newest_version_is_kept() {
    let (server, pool) = common::setup().await;
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    assert_eq!(put_backup(&server, &mac, &first).await.0, StatusCode::OK);
    for v in 1..12 {
        let mut flood = backup(v, "k1");
        flood["writer"] = json!("laptop-000000000");
        assert_eq!(put_backup(&server, &laptop, &flood).await.0, StatusCode::OK);
    }
    let versions: Vec<i64> = sqlx::query_scalar("SELECT version FROM dm_key_backups ORDER BY version")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(versions, [1, 5, 6, 7, 8, 9, 10, 11, 12]);
}

/// A computer removed from the account never gets the backup key again: no version may seal it
/// one. And one person writes only so many versions a minute: those the server takes count, not
/// refused ones nor approved key changes, which never wait.
#[tokio::test]
async fn a_removed_computer_stays_out_and_writes_are_limited() {
    let pool = common::setup_test_db().await;
    let config = Config {
        dm_backup_writes_per_minute: 3,
        ..common::test_config()
    };
    let server = common::serve(pool.clone(), config);
    let (_, mac) = common::create_test_user(&pool, "alice").await;
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    assert_eq!(put_backup(&server, &mac, &first).await.0, StatusCode::OK);
    let mut removal = backup(1, "k2");
    removal["writer"] = json!("mac-000000000000");
    removal["removeDevices"] = json!(["laptop-000000000"]);
    assert_eq!(put_backup(&server, &mac, &removal).await.0, StatusCode::OK);
    let mut back = backup(2, "k2");
    back["writer"] = json!("mac-000000000000");
    back["deviceKeys"] = json!({ "mac-000000000000": "d3JhcHBlZA==", "laptop-000000000": "d3JhcHBlZA==" });
    assert_eq!(put_backup(&server, &mac, &back).await.0, StatusCode::BAD_REQUEST);
    for v in 2..5 {
        let mut next = backup(v, "k2");
        next["writer"] = json!("mac-000000000000");
        assert_eq!(put_backup(&server, &mac, &next).await.0, StatusCode::OK, "write {v}");
    }
    let mut next = backup(5, "k2");
    next["writer"] = json!("mac-000000000000");
    assert_eq!(put_backup(&server, &mac, &next).await.0, StatusCode::TOO_MANY_REQUESTS);
    let mut removal = backup(5, "k3");
    removal["writer"] = json!("mac-000000000000");
    removal["removeDevices"] = json!(["phone-0000000000"]);
    assert_eq!(put_backup(&server, &mac, &removal).await.0, StatusCode::OK);
}

/// Refused writes are held off per session: past the limit that session gets 429 for the rest of
/// the minute, while the account's other sessions write as before, and the same session still
/// gets an approved key change through. Only a live grant lifts the hold.
#[tokio::test]
async fn refused_writes_hold_off_only_their_session_and_never_an_approval() {
    let pool = common::setup_test_db().await;
    let config = Config {
        dm_backup_refusals_per_minute: 2,
        ..common::test_config()
    };
    let server = common::serve(pool.clone(), config);
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    // With only the grant given, as an ordinary write goes (none).
    async fn put(server: &TestServer, token: &str, body: &Value, grant: &str) -> StatusCode {
        common::bind(server, token, body).await;
        let mut req = server.put("/api/users/me/dm-key-backup").authorization_bearer(token);
        if !grant.is_empty() {
            req = req.add_header("x-flux-reauth", grant.to_string());
        }
        req.json(body).await.status_code()
    }
    let mut first = backup(0, "k1");
    first["writer"] = json!("mac-000000000000");
    assert_eq!(put_backup(&server, &mac, &first).await.0, StatusCode::OK);
    // The laptop's session shows a write key that isn't the backup key's.
    let mut junk = backup(1, "k1");
    junk["writer"] = json!("laptop-000000000");
    junk["writeProof"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    let mut statuses = Vec::new();
    for _ in 0..3 {
        statuses.push(put(&server, &laptop, &junk, "").await);
    }
    assert_eq!(statuses, [StatusCode::FORBIDDEN, StatusCode::FORBIDDEN, StatusCode::TOO_MANY_REQUESTS]);
    let mut next = backup(1, "k1");
    next["writer"] = json!("mac-000000000000");
    assert_eq!(put(&server, &mac, &next, "").await, StatusCode::OK);
    // The Mac's own session, held off after two refused writes, still removes the laptop.
    let mut stale = backup(1, "k1");
    stale["writer"] = json!("mac-000000000000");
    for _ in 0..2 {
        assert_eq!(put(&server, &mac, &stale, "").await, StatusCode::CONFLICT);
    }
    let mut ordinary = backup(2, "k1");
    ordinary["writer"] = json!("mac-000000000000");
    assert_eq!(put(&server, &mac, &ordinary, "").await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(put(&server, &mac, &ordinary, "not-a-grant").await, StatusCode::TOO_MANY_REQUESTS);
    let mut removal = backup(2, "k2");
    removal["writer"] = json!("mac-000000000000");
    removal["removeDevices"] = json!(["laptop-000000000"]);
    let grant = common::grant_for(&server, &mac, &removal).await;
    assert_eq!(put(&server, &mac, &removal, &grant).await, StatusCode::OK);
}

/// A version seals the backup key for a computer the latest didn't only if that computer is the
/// one writing it, and leaves out one the latest sealed it for only as an approved removal or
/// start over: a computer still in the account can't add a computer of its own, nor lock the
/// others out.
#[tokio::test]
async fn only_a_computer_adds_itself_and_only_an_approval_leaves_one_out() {
    let pool = common::setup_test_db().await;
    let server = common::serve(pool.clone(), common::test_config());
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let version = |expected: i64, key: &str, writer: &str, sealed: &[&str]| {
        let mut body = backup(expected, key);
        body["writer"] = json!(writer);
        body["deviceKeys"] = Value::Object(sealed.iter().map(|id| (id.to_string(), json!("d3JhcHBlZA=="))).collect());
        body
    };
    assert_eq!(put_backup(&server, &mac, &version(0, "k1", "mac-000000000000", &["mac-000000000000"])).await.0, StatusCode::OK);
    // The laptop joins by writing itself in.
    assert_eq!(put_backup(&server, &laptop, &version(1, "k1", "laptop-000000000", &["mac-000000000000", "laptop-000000000"])).await.0, StatusCode::OK);
    // Neither adds another computer, nor leaves one out, in an ordinary write.
    for (token, body) in [
        (&laptop, version(2, "k1", "laptop-000000000", &["mac-000000000000", "laptop-000000000", "planted-00000000"])),
        (&laptop, version(2, "k1", "laptop-000000000", &["laptop-000000000"])),
        (&mac, version(2, "k1", "mac-000000000000", &["mac-000000000000", "laptop-000000000", "planted-00000000"])),
        (&mac, version(2, "k1", "mac-000000000000", &["mac-000000000000"])),
    ] {
        let (status, answer) = put_backup(&server, token, &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} got {answer}");
    }
    // An approved removal leaves the laptop out, but adds nobody either.
    let mut planting = version(2, "k2", "mac-000000000000", &["mac-000000000000", "planted-00000000"]);
    planting["removeDevices"] = json!(["laptop-000000000"]);
    assert_eq!(put_backup(&server, &mac, &planting).await.0, StatusCode::BAD_REQUEST);
    let mut removal = version(2, "k2", "mac-000000000000", &["mac-000000000000"]);
    removal["removeDevices"] = json!(["laptop-000000000"]);
    assert_eq!(put_backup(&server, &mac, &removal).await.0, StatusCode::OK);
    let latest: i64 = sqlx::query_scalar("SELECT MAX(version) FROM dm_key_backups").fetch_one(&pool).await.unwrap();
    assert_eq!(latest, 3);
}

/// The newest eight versions are kept, whatever key seals them: an older sealed key (the 0.7
/// recovery key's) keeps no version of its own any more; the rest go.
#[tokio::test]
async fn old_versions_go_whatever_key_seals_them() {
    let (server, pool) = common::setup().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    for v in 0..12 {
        let mut body = backup(v, "k1");
        body["sealedKey"] = json!(if v < 3 { "c2VhbGVkLTE=" } else { "c2VhbGVkLTI=" });
        assert_eq!(put_backup(&server, &alice, &body).await.0, StatusCode::OK);
    }
    let versions: Value = server
        .get("/api/users/me/dm-key-backups")
        .authorization_bearer(&alice)
        .await
        .json();
    let numbers: Vec<i64> = versions["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["version"].as_i64().unwrap())
        .collect();
    assert_eq!(numbers, [12, 11, 10, 9, 8, 7, 6, 5]);
}

/// 0.6 apps upload their key on every start: partners hear a run of changes once at once and
/// once at the end of the window, not once each.
#[tokio::test]
async fn partners_hear_a_run_of_0_6_uploads_at_most_once_a_window() {
    let config = Config {
        key_announce_every: Duration::from_millis(800),
        ..common::test_config()
    };
    let (base, pool) = start_server_with(config).await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    dm_between(&pool, &alice_id, &bob_id).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    drain_messages(&mut bob_ws).await;
    let client = reqwest::Client::new();
    for i in 0..5 {
        let status = client
            .put(format!("{base}/api/users/me/public-key"))
            .bearer_auth(&alice)
            .json(&json!({ "publicKey": common::public_key(40 + i) }))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, 204);
    }
    let at_once = of_type(&drain_messages(&mut bob_ws).await, "dm_key_changed").len();
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let at_the_end = of_type(&drain_messages(&mut bob_ws).await, "dm_key_changed").len();
    assert_eq!((at_once, at_the_end), (1, 1));
}

/// The person rotates (a new account key, every computer kept): the people with DMs with them
/// hear the key changed, as for any key change.
#[tokio::test]
async fn partners_hear_a_rotation() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    dm_between(&pool, &alice_id, &bob_id).await;
    assert_eq!(rest_put_backup(&base, &alice, &backup(0, "k1")).await, 200);
    let mut bob_ws = ws_connect(&base, &bob).await;
    drain_messages(&mut bob_ws).await;
    let rotation = backup(1, "k2");
    assert_eq!(common::binding_for(&rotation)["action"], "rotate");
    assert_eq!(rest_put_backup(&base, &alice, &rotation).await, 200);
    let events = drain_messages(&mut bob_ws).await;
    assert_eq!(of_type(&events, "dm_key_changed"), [&json!({ "type": "dm_key_changed", "userId": alice_id })]);
}

/// A user claims at most ten new computer ids a day that the latest key backup version doesn't
/// seal (keys.rs, NEW_DEVICES_PER_DAY): enough to set up every computer in a day, not unlimited.
/// An id the user has, or one the latest version seals, always works; the count is in the
/// database, so a restart doesn't forget it; it is per user, and a day long.
#[tokio::test]
async fn a_user_claims_at_most_ten_new_computers_a_day() {
    let pool = common::setup_test_db().await;
    let server = common::serve(pool.clone(), common::test_config());
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let touch = |server: &TestServer, token: &str, id: &str| {
        server.put(&format!("/api/users/me/dm-devices/{id}")).authorization_bearer(token.to_string())
    };
    let session = || flux_server::auth::create_session(&pool, &alice_id);
    // The Mac (her first new id) sets up, sealing the backup key for itself and her laptop.
    let mut first = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": k("k1"), "sealedKey": "c2VhbGVk",
        "deviceKeys": { "mac-000000000000": "d3JhcHBlZA==", "laptop-000000000": "d3JhcHBlZA==" }, "data": "ring", "pastPublicKeys": [],
    }));
    first["writer"] = json!("mac-000000000000");
    assert_eq!(put_backup(&server, &mac, &first).await.0, StatusCode::OK);
    // Nine more new ids, each its own session's: the second to the tenth of the day.
    for i in 1..=9 {
        touch(&server, &session().await.unwrap(), &format!("new-{i:012}")).await.assert_status(StatusCode::NO_CONTENT);
    }
    // The eleventh waits.
    let res = touch(&server, &session().await.unwrap(), "new-000000000010").await;
    assert_eq!((res.status_code(), res.json::<Value>()["reason"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("busy")));
    // A restart doesn't forget them.
    let server = common::serve(pool.clone(), common::test_config());
    touch(&server, &session().await.unwrap(), "new-000000000011").await.assert_status(StatusCode::TOO_MANY_REQUESTS);
    // A computer she has, and one the latest version seals, still go.
    touch(&server, &mac, "mac-000000000000").await.assert_status(StatusCode::NO_CONTENT);
    touch(&server, &session().await.unwrap(), "laptop-000000000").await.assert_status(StatusCode::NO_CONTENT);
    let devices: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM dm_devices WHERE user_id = ?")
        .bind(&alice_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(devices, 11, "mac, new-1 to new-9, and laptop");
    // Another user's are their own.
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    touch(&server, &bob, "bobs-pc-00000000").await.assert_status(StatusCode::NO_CONTENT);
    // A day on, she may claim new ones again.
    let day_ago = (chrono::Utc::now() - chrono::Duration::hours(25)).to_rfc3339();
    sqlx::query("UPDATE dm_device_claims SET claimed_at = ? WHERE user_id = ?")
        .bind(day_ago)
        .bind(&alice_id)
        .execute(&pool)
        .await
        .unwrap();
    touch(&server, &session().await.unwrap(), "new-000000000012").await.assert_status(StatusCode::NO_CONTENT);
}
