//! DM keys (docs/E2EE.md, "Direct messages"): the public key history, key backups, the
//! computers' last-seen times, re-shared conversation keys, the gateway events they cause and
//! the linking relay.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};

async fn put_public_key(server: &TestServer, token: &str, key: &str) -> StatusCode {
    server
        .put("/api/users/me/public-key")
        .authorization_bearer(token)
        .json(&json!({ "publicKey": key }))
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

fn history(keys: &Value) -> Vec<&str> {
    let mut out: Vec<&str> = keys["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["publicKey"].as_str().unwrap())
        .collect();
    out.sort_unstable();
    out
}

fn backup(expected: i64, key: &str) -> Value {
    json!({
        "expectedVersion": expected,
        "publicKey": key,
        "sealedKey": "c2VhbGVk",
        "deviceKeys": { "device-1": "d3JhcHBlZA==" },
        "data": format!("ring-for-{key}"),
        "pastPublicKeys": [],
    })
}

/// A grant for one DM key change; test deployments hand one out without Athion. Key changes
/// need one (tests/reauth_test.rs); these tests are about the rest, so every write carries one.
async fn grant(server: &TestServer, token: &str) -> String {
    let body: Value = server
        .post("/api/auth/test-reauth")
        .authorization_bearer(token)
        .await
        .json();
    body["grant"].as_str().unwrap().to_string()
}

async fn put_backup(server: &TestServer, token: &str, body: &Value) -> (StatusCode, Value) {
    let grant = grant(server, token).await;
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
    assert_eq!(keys["current"], "a2");
    assert_eq!(keys["setUp"], false);
    assert_eq!(history(&keys), ["a1", "a2"]);
    // The old route still answers with the current key only.
    let current: Value = server
        .get(&format!("/api/users/{alice_id}/public-key"))
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(current["publicKey"], "a2");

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
    // A 0.6 computer of hers starts: its key is kept in the history, but stays not current.
    assert_eq!(put_public_key(&server, &alice, "a2").await, StatusCode::CONFLICT);
    let keys = public_keys(&server, &bob, &alice_id).await;
    assert_eq!(keys["current"], "account");
    assert_eq!(keys["setUp"], true);
    assert_eq!(history(&keys), ["a1", "a2", "account"]);
    let current: Value = server
        .get(&format!("/api/users/{alice_id}/public-key"))
        .authorization_bearer(&bob)
        .await
        .json();
    assert_eq!(current["publicKey"], "account");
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
    let mut next = backup(1, "k2");
    next["pastPublicKeys"] = json!(["k1", "old-install-key"]);
    let (status, body) = put_backup(&server, &alice, &next).await;
    assert_eq!((status, body["version"].as_i64()), (StatusCode::OK, Some(2)));
    let (status, _) = put_backup(&server, &alice, &backup(1, "k3")).await;
    assert_eq!(status, StatusCode::CONFLICT);

    let now = latest(alice.clone()).await;
    assert_eq!(now["version"], 2);
    assert_eq!(now["publicKey"], "k2");
    assert_eq!(now["data"], "ring-for-k2");
    assert_eq!(now["sealedKey"], "c2VhbGVk");
    assert_eq!(now["deviceKeys"], json!({ "device-1": "d3JhcHBlZA==" }));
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
    assert_eq!(keys["current"], "k2");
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
        ("deviceKeys", json!({ "device-1": 5 })),
        ("pastPublicKeys", json!([""])),
    ] {
        let mut body = backup(0, "k");
        body[field] = value;
        cases.push(body);
    }
    let mut many = backup(0, "k");
    many["deviceKeys"] = (0..65).map(|i| (format!("d{i}"), json!("x"))).collect();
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
    let grant: Value = client
        .post(format!("{base}/api/auth/test-reauth"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    client
        .put(format!("{base}/api/users/me/dm-key-backup"))
        .bearer_auth(token)
        .header("x-flux-reauth", grant["grant"].as_str().unwrap())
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
            .json(&json!({ "publicKey": key }))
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
        .json(&json!({ "publicKey": "b1" }))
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

/// DMs don't depend on keys: whatever a 0.6 app sends after its account is set up is stored
/// and delivered as before.
#[tokio::test]
async fn dms_from_0_6_apps_are_still_accepted() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let dm = dm_between(&pool, &alice_id, &bob_id).await;
    assert_eq!(rest_put_backup(&base, &alice, &backup(0, "k1")).await, 200);
    let mut bob_ws = ws_connect(&base, &bob).await;
    send_json(&mut bob_ws, &json!({ "type": "join_dm", "dmChannelId": dm })).await;
    drain_messages(&mut bob_ws).await;

    let mut alice_06 = ws_connect(&base, &alice).await;
    send_json(
        &mut alice_06,
        &json!({ "type": "send_dm", "dmChannelId": dm, "ciphertext": "sealed-by-0.6", "mlsEpoch": 1 }),
    )
    .await;
    let events = drain_messages(&mut bob_ws).await;
    let delivered = of_type(&events, "dm_message");
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0]["message"]["ciphertext"], "sealed-by-0.6");
}

/// The id the server gave `ws`'s connection, learned from a link message it relays.
async fn connection_id(sender: &mut WsStream, receiver: &mut WsStream) -> u64 {
    send_json(sender, &json!({ "type": "dm_link", "payload": { "kind": "hello" } })).await;
    let events = drain_messages(receiver).await;
    of_type(&events, "dm_link")[0]["from"].as_u64().unwrap()
}

#[tokio::test]
async fn link_messages_stay_between_one_users_connections() {
    let (base, pool) = start_server().await;
    let (_, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let mut new_computer = ws_connect(&base, &alice).await;
    let mut old_computer = ws_connect(&base, &alice).await;
    let mut third = ws_connect(&base, &alice).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    for ws in [&mut new_computer, &mut old_computer, &mut third, &mut bob_ws] {
        drain_messages(ws).await;
    }

    // A request goes to all of Alice's other connections, not back to the sender or to Bob.
    let request = json!({ "kind": "request", "requestId": "r1", "commitment": "c" });
    send_json(&mut new_computer, &json!({ "type": "dm_link", "payload": request })).await;
    let heard = drain_messages(&mut old_computer).await;
    let relayed = of_type(&heard, "dm_link");
    assert_eq!(relayed.len(), 1);
    assert_eq!(relayed[0]["payload"], request);
    let new_id = relayed[0]["from"].as_u64().unwrap();
    assert_eq!(of_type(&drain_messages(&mut third).await, "dm_link").len(), 1);
    assert!(drain_messages(&mut new_computer).await.is_empty());
    assert!(drain_messages(&mut bob_ws).await.is_empty());

    // An answer to one connection reaches only it.
    let accept = json!({ "kind": "accept", "requestId": "r1", "publicKey": "k" });
    send_json(&mut old_computer, &json!({ "type": "dm_link", "to": new_id, "payload": accept })).await;
    let heard = drain_messages(&mut new_computer).await;
    assert_eq!(of_type(&heard, "dm_link")[0]["payload"], accept);
    assert!(drain_messages(&mut third).await.is_empty());

    // Bob can't reach Alice's connections, even by id; junk goes nowhere.
    let old_id = connection_id(&mut old_computer, &mut third).await;
    drain_messages(&mut new_computer).await;
    for to in [new_id, old_id] {
        send_json(&mut bob_ws, &json!({ "type": "dm_link", "to": to, "payload": accept })).await;
    }
    send_json(&mut old_computer, &json!({ "type": "dm_link", "payload": "not an object" })).await;
    let huge = json!({ "kind": "payload", "sealed": "x".repeat(70_000) });
    send_json(&mut old_computer, &json!({ "type": "dm_link", "payload": huge })).await;
    for ws in [&mut new_computer, &mut old_computer, &mut third] {
        assert!(drain_messages(ws).await.is_empty());
    }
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
    let (_, alice) = common::create_test_user(&pool, "alice").await;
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
    // The apps make ids as base64url.
    for id in ["mac-1", "win_dows-2", "mac-1"] {
        server
            .put(&format!("/api/users/me/dm-devices/{id}"))
            .authorization_bearer(&alice)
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
    assert_eq!(ids(&list(alice.clone()).await), ["mac-1", "win_dows-2"]);
    assert!(ids(&list(bob.clone()).await).is_empty());
    // Bob can't forget Alice's computers.
    server
        .delete("/api/users/me/dm-devices/mac-1")
        .authorization_bearer(&bob)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert_eq!(ids(&list(alice.clone()).await).len(), 2);
    server
        .delete("/api/users/me/dm-devices/win_dows-2")
        .authorization_bearer(&alice)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert_eq!(ids(&list(alice).await), ["mac-1"]);
}
