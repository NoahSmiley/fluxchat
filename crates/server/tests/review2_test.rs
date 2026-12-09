//! Second adversarial review of the DM keys (2026-12-06, b4b4177): what one session token can do
//! on the server alone. Each test states what the design promises (docs/E2EE.md) and FAILS while
//! the attack works.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

async fn put_backup(server: &TestServer, token: &str, body: &Value) -> (StatusCode, Value) {
    let response = server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(token)
        .json(body)
        .await;
    let status = response.status_code();
    (status, response.json::<Value>())
}

/// A version as the Mac writes one: from its own session, showing the write key made from the
/// backup key it holds (common::as_computer).
fn version(expected: i64, key: u64, sealed: &str, data: &str) -> Value {
    common::as_computer(json!({
        "expectedVersion": expected,
        "publicKey": common::public_key(key),
        "sealedKey": sealed,
        "deviceKeys": { "mac-000000000000": "c2VhbGVkLWZvci1tYWM=" },
        "data": data,
        "pastPublicKeys": [],
        "writer": "mac-000000000000",
    }))
}

/// R2-1, server side. The account's computers wrote versions 1 and 2 (the recovery key opens
/// them). A stolen session writes nine more that keep the key (no approval asked) and copy the
/// sealed key. Pruning keeps one version per sealed key outside the newest eight, so none of the
/// real versions is left, and version 3 is gone too: every computer that trusts version 2 sees a
/// gap and, by design, won't write over it ("Trusting a version").
#[tokio::test]
async fn nine_junk_versions_leave_no_version_the_recovery_key_opens() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let sealed = "cmVhbC1zZWFsZWQta2V5"; // the real backup key, sealed by the recovery key
    // The Mac sets up (with the approval setting up needs, R2-4) and writes again, as itself.
    let first = version(0, 1, sealed, "the-real-ring");
    common::bind(&server, &alice, &first).await;
    let grant = common::grant_for(&server, &alice, &first).await;
    let response = server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(&alice)
        .add_header("x-flux-reauth", grant)
        .json(&first)
        .await;
    assert_eq!(response.status_code(), StatusCode::OK);
    let (status, _) = put_backup(&server, &alice, &version(1, 1, sealed, "the-real-ring")).await;
    assert_eq!(status, StatusCode::OK);
    // Any other session of Alice's: a 0.6 install's, or a token taken from one of her computers.
    // It doesn't hold the backup key, so it can't show the write key; nor can it be the Mac.
    let thief = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let mut refused = Vec::new();
    for v in 2..11 {
        // On the latest version each time, as nothing it writes lands.
        let mut junk = version(2, 1, sealed, "junk");
        junk["writeProof"] = json!(STANDARD.encode([100 + v as u8; 32]));
        refused.push(put_backup(&server, &thief, &junk).await.0);
        // As a computer of its own it is no better off.
        junk["writer"] = json!("thief-computer-0");
        common::bind(&server, &thief, &junk).await;
        refused.push(put_backup(&server, &thief, &junk).await.0);
    }
    assert!(refused.iter().all(|s| *s == StatusCode::FORBIDDEN), "{refused:?}");
    let real: Vec<i64> = sqlx::query_scalar(
        "SELECT version FROM dm_key_backups WHERE data = 'the-real-ring' ORDER BY version",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let latest: Value = server
        .get("/api/users/me/dm-key-backup")
        .authorization_bearer(&alice)
        .await
        .json();
    // Both real versions are there, and none came after them: no gap for any computer.
    assert!(
        real == [1, 2] && latest["backup"]["version"] == 2,
        "real versions left: {real:?}; latest: {}", latest["backup"]["version"],
    );
}

/// R2-4, server side. An account that hasn't set up yet (most accounts right after the update,
/// and every one that chose Later) is set up by whoever holds a session token: the first version
/// needs no approval and its key becomes the account's set-up key. After that the owner's own
/// apps can't put their key back (409), and changing it needs an Athion approval.
#[tokio::test]
async fn a_stolen_session_sets_up_an_account_with_its_own_key() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let thief = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    // Alice's app uploaded her key as 0.6 and 0.7-before-setup do.
    server
        .put("/api/users/me/public-key")
        .authorization_bearer(&alice)
        .json(&json!({ "publicKey": common::public_key(1) }))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let (status, _) = put_backup(&server, &thief, &version(0, 66, "dGhpZWY=", "thief-ring")).await;
    let keys: Value = server
        .get(&format!("/api/users/{alice_id}/public-keys"))
        .authorization_bearer(&alice)
        .await
        .json();
    let back = server
        .put("/api/users/me/public-key")
        .authorization_bearer(&alice)
        .json(&json!({ "publicKey": common::public_key(1) }))
        .await
        .status_code();
    assert!(
        status != StatusCode::OK,
        "first version without approval: {status}; Alice's current key is now the thief's ({}), set up: {}; her app putting hers back: {back}",
        keys["current"] == json!(common::public_key(66)),
        keys["setUp"],
    );
}

/// Sessions and computers. Any session that hasn't said which computer it is (a 0.6 app's, a
/// stolen one) can claim another computer's id: the server has no proof it is that computer.
/// Its DMs then lose the fromOldApp mark, and it refreshes that computer's "last seen".
#[tokio::test]
async fn any_unbound_session_can_claim_an_existing_computer() {
    let (base, pool) = start_server().await;
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let stolen = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    let dm = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, '')")
        .bind(&dm)
        .bind(alice_id.as_str().min(bob_id.as_str()))
        .bind(alice_id.as_str().max(bob_id.as_str()))
        .execute(&pool)
        .await
        .unwrap();
    let client = reqwest::Client::new();
    let touch = |token: String| {
        let client = client.clone();
        let base = base.clone();
        async move {
            client
                .put(format!("{base}/api/users/me/dm-devices/mac-device-id-00"))
                .bearer_auth(token)
                .send()
                .await
                .unwrap()
                .status()
        }
    };
    assert_eq!(touch(mac.clone()).await, 204);
    let backup = version(0, 1, "c2VhbGVk", "ring");
    // Setting up needs a fresh approval now (R2-4): the app's setup carries one.
    let grant: Value = client
        .post(format!("{base}/api/auth/test-reauth"))
        .bearer_auth(&mac)
        .json(&common::binding_for(&backup))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let status = client
        .put(format!("{base}/api/users/me/dm-key-backup"))
        .bearer_auth(&mac)
        .header("x-flux-reauth", grant["grant"].as_str().unwrap())
        .json(&backup)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status, 200);
    // The stolen session says it is the Mac.
    let claimed = touch(stolen.clone()).await;
    let mut bob_ws = ws_connect(&base, &bob).await;
    send_json(&mut bob_ws, &json!({ "type": "join_dm", "dmChannelId": dm })).await;
    drain_messages(&mut bob_ws).await;
    let mut thief_ws = ws_connect(&base, &stolen).await;
    send_json(
        &mut thief_ws,
        &json!({ "type": "send_dm", "dmChannelId": dm, "ciphertext": "from-the-stolen-session", "mlsEpoch": 1 }),
    )
    .await;
    let events = drain_messages(&mut bob_ws).await;
    let marked = events
        .iter()
        .filter(|e| e["type"] == "dm_message")
        .map(|e| e["message"]["fromOldApp"].clone())
        .collect::<Vec<_>>();
    assert!(
        claimed == 409,
        "a second session claiming the Mac's id answers {claimed}; its DM's fromOldApp: {marked:?}",
    );
}
