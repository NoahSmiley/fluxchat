//! Notes to yourself (docs/E2EE.md, "Notes to yourself"): the DM whose two people are the same
//! person, one each, listed and read like any DM; taken only sealed with the account's current key
//! to itself; nobody else in it, and nobody notified or counting it unread.

mod common;

use axum::http::StatusCode;
use common::apns::{self, MockApns};
use common::ws_helpers::{
    drain_messages, send_json, start_server, start_server_with, ws_connect, WsStream,
};
use serde_json::{json, Value};
use sqlx::SqlitePool;

/// The id of the key `common::public_key(n)` makes, as the apps name it in a v2 header.
fn kid(n: u64) -> String {
    common::key_id(&common::public_key(n))
}

/// A note as the apps seal one: v2, under `id`, from key `from` to key `to`.
fn note(id: &str, from: &str, to: &str) -> String {
    format!("v2:{id}:{from}:{to}:1:c2VhbGVkIG5vdGU=")
}

fn send(dm: &str, ciphertext: &str, id: &str) -> Value {
    json!({ "type": "send_dm", "dmChannelId": dm, "ciphertext": ciphertext, "mlsEpoch": 1, "id": id })
}

fn of_type<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["type"] == kind).collect()
}

/// `token`'s notes to themselves (POST /api/dms with their own id): the channel's id.
async fn notes(base: &str, token: &str, own_id: &str) -> Value {
    let res = reqwest::Client::new()
        .post(format!("{base}/api/dms"))
        .bearer_auth(token)
        .json(&json!({ "userId": own_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    res.json().await.unwrap()
}

/// A version of `token`'s key backup with key `n`, written by computer `writer` (which it seals),
/// as a computer writes one: with an approval when it changes the account's key.
async fn put_backup(base: &str, token: &str, expected: i64, n: u64, writer: &str) -> u16 {
    let client = reqwest::Client::new();
    let body = common::as_computer(json!({
        "expectedVersion": expected,
        "publicKey": common::public_key(n),
        "sealedKey": "c2VhbGVk",
        "deviceKeys": { writer: "d3JhcHBlZA==" },
        "data": format!("ring-{n}"),
        "pastPublicKeys": [],
        "writer": writer,
    }));
    let touched = client
        .put(format!("{base}/api/users/me/dm-devices/{writer}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(touched.status(), 204);
    let grant: Value = client
        .post(format!("{base}/api/auth/test-reauth"))
        .bearer_auth(token)
        .json(&common::binding_for(&body))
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
        .json(&body)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

async fn stored(pool: &SqlitePool) -> Vec<String> {
    sqlx::query_scalar("SELECT id FROM dm_messages ORDER BY created_at")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Sends `ciphertext` under `id` from `ws` and gives what that connection heard back.
async fn send_from(ws: &mut WsStream, dm: &str, ciphertext: &str, id: &str) -> Vec<Value> {
    send_json(ws, &send(dm, ciphertext, id)).await;
    drain_messages(ws).await
}

#[tokio::test]
async fn your_notes_are_one_dm_listed_with_you_as_the_other_person() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;

    // Asked for again, and from another computer: the same one.
    let first = notes(&base, &alice, &alice_id).await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id)
        .await
        .unwrap();
    for token in [&alice, &laptop] {
        assert_eq!(notes(&base, token, &alice_id).await["id"], first["id"]);
    }
    assert_eq!(first["otherUser"]["id"], json!(alice_id));
    assert_eq!(first["otherUser"]["username"], "alice");
    let rows: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM dm_channels WHERE user1_id = ?1 AND user2_id = ?1",
    )
    .bind(&alice_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(rows, 1);

    // Listed once, beside her DMs with others; Bob's list has his own, not hers.
    let with_bob = notes(&base, &alice, &bob_id).await;
    let bobs_notes = notes(&base, &bob, &bob_id).await;
    let list = |token: String| {
        let url = format!("{base}/api/dms");
        async move {
            let body: Vec<Value> = reqwest::Client::new()
                .get(url)
                .bearer_auth(token)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let mut pairs: Vec<(String, String)> = body
                .iter()
                .map(|d| {
                    (
                        d["id"].as_str().unwrap().to_string(),
                        d["otherUser"]["username"].as_str().unwrap().to_string(),
                    )
                })
                .collect();
            pairs.sort();
            pairs
        }
    };
    let mut expected = vec![
        (
            first["id"].as_str().unwrap().to_string(),
            "alice".to_string(),
        ),
        (
            with_bob["id"].as_str().unwrap().to_string(),
            "bob".to_string(),
        ),
    ];
    expected.sort();
    assert_eq!(list(alice.clone()).await, expected);
    let mut expected = vec![
        (
            bobs_notes["id"].as_str().unwrap().to_string(),
            "bob".to_string(),
        ),
        (
            with_bob["id"].as_str().unwrap().to_string(),
            "alice".to_string(),
        ),
    ];
    expected.sort();
    assert_eq!(list(bob.clone()).await, expected);
}

#[tokio::test]
async fn nobody_else_reads_or_writes_your_notes() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (_, bob) = common::create_test_user(&pool, "bob").await;
    let dm = notes(&base, &alice, &alice_id).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(put_backup(&base, &alice, 0, 1, "mac-000000000000").await, 200);
    let client = reqwest::Client::new();
    for path in [
        format!("/api/dms/{dm}/messages"),
        format!("/api/dms/{dm}/messages/search"),
        format!("/api/dms/{dm}/key-shares"),
    ] {
        let res = client
            .get(format!("{base}{path}"))
            .bearer_auth(&bob)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "{path}");
    }
    let shared = client
        .post(format!("{base}/api/dms/{dm}/key-shares"))
        .bearer_auth(&bob)
        .json(&json!({ "data": "sealed-keys" }))
        .send()
        .await
        .unwrap();
    assert_eq!(shared.status(), StatusCode::FORBIDDEN);

    // Bob can't open it on the gateway, nor send into it: he hears nothing, nothing is stored.
    let mut alice_ws = ws_connect(&base, &alice).await;
    send_json(
        &mut alice_ws,
        &json!({ "type": "join_dm", "dmChannelId": dm }),
    )
    .await;
    drain_messages(&mut alice_ws).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    send_json(
        &mut bob_ws,
        &json!({ "type": "join_dm", "dmChannelId": dm }),
    )
    .await;
    let id = uuid::Uuid::new_v4().to_string();
    send_from(&mut bob_ws, &dm, &note(&id, &kid(1), &kid(1)), &id).await;
    assert!(stored(&pool).await.is_empty());
    assert!(of_type(&drain_messages(&mut alice_ws).await, "dm_message").is_empty());

    // Her own note, from the computer that set her up, reaches her other computer that has her
    // notes open, and never Bob, though he asked to join them.
    let laptop = flux_server::auth::create_session(&pool, &alice_id)
        .await
        .unwrap();
    let mut laptop_ws = ws_connect(&base, &laptop).await;
    send_json(
        &mut laptop_ws,
        &json!({ "type": "join_dm", "dmChannelId": dm }),
    )
    .await;
    drain_messages(&mut laptop_ws).await;
    let id = uuid::Uuid::new_v4().to_string();
    send_json(&mut alice_ws, &send(&dm, &note(&id, &kid(1), &kid(1)), &id)).await;
    let heard = drain_messages(&mut laptop_ws).await;
    assert_eq!(of_type(&heard, "dm_message").len(), 1, "{heard:?}");
    assert!(of_type(&drain_messages(&mut bob_ws).await, "dm_message").is_empty());
    assert_eq!(stored(&pool).await, [id]);
}

/// A note is taken only as the apps seal one: v2, under the id it names, from and to the key the
/// latest version names. Before setup, under another key, or after the key changed: refused, and
/// the computer told, naming the note.
#[tokio::test]
async fn a_note_is_taken_only_sealed_with_the_accounts_current_key_to_itself() {
    let (base, pool) = start_server().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let dm = notes(&base, &alice, &alice_id).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mac = flux_server::auth::create_session(&pool, &alice_id)
        .await
        .unwrap();
    let mut mac_ws = ws_connect(&base, &mac).await;
    drain_messages(&mut mac_ws).await;
    let refused = |heard: &[Value], id: &str| {
        let errors = of_type(heard, "error");
        errors.len() == 1
            && errors[0]["nonce"] == json!(id)
            && errors[0]["message"]
                .as_str()
                .is_some_and(|m| m.starts_with("Not sent"))
    };

    // Before the account set up: nothing to seal with.
    let early = uuid::Uuid::new_v4().to_string();
    let heard = send_from(&mut mac_ws, &dm, &note(&early, &kid(1), &kid(1)), &early).await;
    assert!(refused(&heard, &early), "{heard:?}");
    assert!(heard[0]["message"]
        .as_str()
        .unwrap()
        .contains("isn't set up yet"));

    assert_eq!(put_backup(&base, &mac, 0, 1, "mac-000000000000").await, 200);
    let mut mac_ws = ws_connect(&base, &mac).await;
    send_json(
        &mut mac_ws,
        &json!({ "type": "join_dm", "dmChannelId": dm }),
    )
    .await;
    drain_messages(&mut mac_ws).await;

    let id = |_: ()| uuid::Uuid::new_v4().to_string();
    let other = id(());
    let wrong: [(String, String); 5] = [
        // The 0.6 format, which names no key and no id.
        ("c2VhbGVk".to_string(), id(())),
        // To another key than its own.
        (note(&other, &kid(1), &kid(2)), other.clone()),
        // Under another id than the one it names.
        (note(&id(()), &kid(1), &kid(1)), id(())),
        // A key the account doesn't have.
        (note(&other, &kid(2), &kid(2)), other.clone()),
        // Saying the account isn't set up.
        (
            format!("v2:{other}:{k}:{k}:0:c2VhbGVk", k = kid(1)),
            other.clone(),
        ),
    ];
    for (ciphertext, id) in &wrong {
        let heard = send_from(&mut mac_ws, &dm, ciphertext, id).await;
        assert!(refused(&heard, id), "{ciphertext}: {heard:?}");
    }
    assert!(stored(&pool).await.is_empty());

    let first = id(());
    let heard = send_from(&mut mac_ws, &dm, &note(&first, &kid(1), &kid(1)), &first).await;
    assert!(of_type(&heard, "error").is_empty(), "{heard:?}");
    assert_eq!(
        of_type(&heard, "dm_message")[0]["message"]["id"],
        json!(first)
    );

    // A rotation (a new account key, every computer kept): the old key is refused from then on,
    // and a note under the new one is dated after the version that made it.
    assert_eq!(put_backup(&base, &mac, 1, 2, "mac-000000000000").await, 200);
    drain_messages(&mut mac_ws).await;
    let late = id(());
    let heard = send_from(&mut mac_ws, &dm, &note(&late, &kid(1), &kid(1)), &late).await;
    assert!(refused(&heard, &late), "{heard:?}");
    assert!(heard[0]["message"]
        .as_str()
        .unwrap()
        .contains("changed just now"));
    let after = id(());
    let heard = send_from(&mut mac_ws, &dm, &note(&after, &kid(2), &kid(2)), &after).await;
    assert!(of_type(&heard, "error").is_empty(), "{heard:?}");
    assert_eq!(stored(&pool).await, [first, after.clone()]);
    let rotated: String = sqlx::query_scalar(
        "SELECT created_at FROM dm_key_backups WHERE user_id = ? AND version = 2",
    )
    .bind(&alice_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let dated: String = sqlx::query_scalar("SELECT created_at FROM dm_messages WHERE id = ?")
        .bind(&after)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(dated > rotated, "{dated} after {rotated}");

    // Still only from a computer the latest version seals, as any DM.
    let unsealed = flux_server::auth::create_session(&pool, &alice_id)
        .await
        .unwrap();
    let mut unsealed_ws = ws_connect(&base, &unsealed).await;
    drain_messages(&mut unsealed_ws).await;
    let dropped = id(());
    let heard = send_from(
        &mut unsealed_ws,
        &dm,
        &note(&dropped, &kid(2), &kid(2)),
        &dropped,
    )
    .await;
    assert!(refused(&heard, &dropped), "{heard:?}");
    assert_eq!(stored(&pool).await.len(), 2);
}

/// Your own notes are never unread, never pushed, and your key changing isn't news to yourself;
/// nor are there keys to re-share with yourself.
#[tokio::test]
async fn notes_raise_nothing() {
    let mock = MockApns::start().await;
    let (key_path, _) = apns::key_file();
    let (base, pool) = start_server_with(apns::config(&mock, &key_path)).await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let client = reqwest::Client::new();
    // Alice is away, with a phone.
    let phone = client
        .put(format!("{base}/api/push/devices/{}", apns::ok_device()))
        .bearer_auth(&alice)
        .json(&json!({ "environment": "sandbox" }))
        .send()
        .await
        .unwrap();
    assert_eq!(phone.status(), 204);
    // The phone reads its read state as it starts: what comes after counts.
    let started = client
        .get(format!("{base}/api/me/read-states"))
        .bearer_auth(&alice)
        .send()
        .await
        .unwrap();
    assert_eq!(started.status(), 200);
    let dm = notes(&base, &alice, &alice_id).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let with_bob = notes(&base, &alice, &bob_id).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mac = flux_server::auth::create_session(&pool, &alice_id)
        .await
        .unwrap();
    assert_eq!(put_backup(&base, &mac, 0, 1, "mac-000000000000").await, 200);
    let mut mac_ws = ws_connect(&base, &mac).await;
    drain_messages(&mut mac_ws).await;
    // Her desktop left idle, so her phone hears what is for her.
    send_json(
        &mut mac_ws,
        &json!({ "type": "update_status", "status": "idle" }),
    )
    .await;
    drain_messages(&mut mac_ws).await;
    for _ in 0..2 {
        let id = uuid::Uuid::new_v4().to_string();
        let heard = send_from(&mut mac_ws, &dm, &note(&id, &kid(1), &kid(1)), &id).await;
        assert!(of_type(&heard, "error").is_empty(), "{heard:?}");
    }
    assert_eq!(stored(&pool).await.len(), 2);
    mock.settled_at(0).await;
    // A DM from Bob, by contrast, is pushed to her.
    let mut bob_ws = ws_connect(&base, &bob).await;
    let id = uuid::Uuid::new_v4().to_string();
    send_json(&mut bob_ws, &send(&with_bob, "c2VhbGVk", &id)).await;
    assert_eq!(
        mock.wait_for(1).await[0].body["flux"]["messageId"],
        json!(id)
    );
    mock.settled_at(1).await;
    drain_messages(&mut bob_ws).await;

    let states: Vec<Value> = client
        .get(format!("{base}/api/me/read-states"))
        .bearer_auth(&alice)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let state = states
        .iter()
        .find(|s| s["channelId"] == json!(dm))
        .expect("the notes' read state");
    assert_eq!(state["unread"], false);
    assert_eq!(state["mentions"], 0);
    let unread = states
        .iter()
        .find(|s| s["channelId"] == json!(with_bob))
        .expect("the DM's read state");
    assert_eq!(unread["unread"], true);
    // Bob's DM alone counts.
    let badge: Value = client
        .get(format!("{base}/api/me/badge"))
        .bearer_auth(&alice)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(badge["badge"], 1);

    // Her key changes: Bob hears of it, she doesn't (her notes aren't a DM with someone).
    let mut alice_ws = ws_connect(&base, &alice).await;
    drain_messages(&mut alice_ws).await;
    assert_eq!(put_backup(&base, &mac, 1, 2, "mac-000000000000").await, 200);
    assert_eq!(
        of_type(&drain_messages(&mut bob_ws).await, "dm_key_changed").len(),
        1
    );
    assert!(of_type(&drain_messages(&mut alice_ws).await, "dm_key_changed").is_empty());

    let shared = client
        .post(format!("{base}/api/dms/{dm}/key-shares"))
        .bearer_auth(&mac)
        .json(&json!({ "data": "sealed-keys" }))
        .send()
        .await
        .unwrap();
    assert_eq!(shared.status(), StatusCode::BAD_REQUEST);
}
