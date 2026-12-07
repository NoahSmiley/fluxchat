//! Third adversarial review of the DM keys (2026-12-07, ae8afdd): the server's side. Each test
//! asserts what the design promises (docs/E2EE.md) and FAILS while the attack works.

mod common;

use axum::{
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use axum_test::TestServer;
use flux_server::config::Config;
use serde_json::{json, Value};

/// Athion's app sign-in API with the athion-reauth.patch applied, as reauth_test.rs fakes it: a
/// code asked for with a re-auth action is echoed as one, and once the person has entered their
/// password for it, polling it says so and hands over a token for /api/auth/ide/me.
async fn athion_after_the_password(email: &'static str) -> String {
    let app = Router::new()
        .route(
            "/api/auth/ide/initiate",
            post(|body: Option<Json<Value>>| async move {
                let action = body.map(|Json(b)| b["reauth"]["action"].clone()).unwrap_or(Value::Null);
                Json(json!({ "code": "c0de", "expiresAt": "2030-01-01T00:00:00Z", "reauth": { "action": action } }))
            }),
        )
        .route(
            "/api/auth/ide/poll",
            post(|| async {
                Json(json!({
                    "status": "complete", "token": "athion-token",
                    "reauthenticated": true, "reauthenticatedAt": "2026-12-07T00:00:00Z",
                }))
            }),
        )
        .route(
            "/api/auth/ide/me",
            get(move || async move { Json(json!({ "email": email, "displayName": "Alice" })) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

async fn put_backup(server: &TestServer, token: &str, body: &Value, grant: Option<String>) -> StatusCode {
    let mut req = server.put("/api/users/me/dm-key-backup").authorization_bearer(token);
    if let Some(grant) = grant {
        req = req.add_header("x-flux-reauth", grant);
    }
    req.json(body).await.status_code()
}

/// A stolen session token (any session of the account: the stolen laptop's, one copied from a
/// computer left unlocked, an old 0.6 app's) holds off the removal meant to sign it out. The limit
/// on backup writes is per account and counted before the server checks who is writing, so the
/// thief's refused writes spend it; the person's approved removal then gets 429, minute after
/// minute, and the thief's session (30 days) is never signed out.
#[tokio::test]
async fn a_stolen_session_cannot_hold_off_a_removal() {
    let pool = common::setup_test_db().await;
    let config = Config {
        dm_backup_writes_per_minute: Config::default().dm_backup_writes_per_minute,
        dm_backup_refusals_per_minute: Config::default().dm_backup_refusals_per_minute,
        ..common::test_config()
    };
    let server = common::serve(pool.clone(), config);
    let (alice_id, mac) = common::create_test_user(&pool, "alice").await;
    let laptop = flux_server::auth::create_session(&pool, &alice_id).await.unwrap();
    for (token, device) in [(&mac, "mac"), (&laptop, "laptop")] {
        let status = server
            .put(&format!("/api/users/me/dm-devices/{device}"))
            .authorization_bearer(token)
            .await
            .status_code();
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    let mut setup = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": common::public_key(1), "sealedKey": "c2VhbGVk",
        "deviceKeys": { "mac": "d3JhcHBlZA==", "laptop": "d3JhcHBlZA==" }, "data": "ring", "pastPublicKeys": [],
    }));
    setup["writer"] = json!("mac");
    let grant = common::grant_for(&server, &mac, &setup).await;
    assert_eq!(put_backup(&server, &mac, &setup, Some(grant)).await, StatusCode::OK);

    // The laptop is stolen. The thief keeps its session busy with writes the server refuses (it
    // shows a write key that isn't the backup key's: 403), until the server answers 429.
    let mut refused = 0;
    for _ in 0..Config::default().dm_backup_writes_per_minute {
        let mut junk = common::as_computer(json!({
            "expectedVersion": 1, "publicKey": common::public_key(1), "sealedKey": "c2VhbGVk",
            "deviceKeys": {}, "data": "junk", "pastPublicKeys": [],
        }));
        junk["writer"] = json!("laptop");
        junk["writeProof"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        match put_backup(&server, &laptop, &junk, None).await {
            StatusCode::FORBIDDEN => refused += 1,
            StatusCode::TOO_MANY_REQUESTS => break,
            other => panic!("a junk write got {other}"),
        }
    }
    // None of them was written: the server refused each, and once its session had made the
    // refusals it may make in a minute, held the rest off.
    assert_eq!(refused, Config::default().dm_backup_refusals_per_minute);
    let latest: Value = server.get("/api/users/me/dm-key-backup").authorization_bearer(&mac).await.json();
    assert_eq!(latest["backup"]["version"], 1);

    // Alice removes the laptop from her Mac, with a fresh approval, as the app does.
    let mut removal = common::as_computer(json!({
        "expectedVersion": 1, "publicKey": common::public_key(2), "sealedKey": "c2VhbGVkLTI=",
        "deviceKeys": { "mac": "d3JhcHBlZA==" }, "data": "ring-2", "pastPublicKeys": [common::public_key(1)],
        "removeDevices": ["laptop"],
    }));
    removal["writer"] = json!("mac");
    let grant = common::grant_for(&server, &mac, &removal).await;
    let removed = put_backup(&server, &mac, &removal, Some(grant)).await;
    let thief_signed_in = server
        .get("/api/users/me/dm-devices")
        .authorization_bearer(&laptop)
        .await
        .status_code()
        == StatusCode::OK;
    assert_eq!(
        (removed, thief_signed_in),
        (StatusCode::OK, false),
        "the removal got {removed}; the stolen laptop's session is still signed in: {thief_signed_in}"
    );
}

/// Confirming it's you is not signing in. The person's app starts an Athion approval for a key
/// change; Athion's page says "Flux wants to confirm it's you to remove a computer" and takes their
/// password. Whoever else holds that code (it travels in the page's address, and anyone can make
/// such a code at Athion's open initiate route, with any phrase) redeems it at Flux's sign-in poll,
/// which doesn't ask what kind of code it was, and gets a Flux session for the person.
#[tokio::test]
async fn a_password_confirmation_is_not_a_sign_in() {
    let pool = common::setup_test_db().await;
    let config = Config {
        athion_url: athion_after_the_password("alice@test.com").await,
        ..common::test_config()
    };
    let server = common::serve(pool.clone(), config);
    let (_, mac) = common::create_test_user(&pool, "alice").await;
    let started: Value = server
        .post("/api/auth/sso/reauth/start")
        .authorization_bearer(&mac)
        .json(&json!({ "action": "remove", "deviceId": "laptop", "keyId": "k".repeat(43) }))
        .await
        .json();
    let code = started["code"].as_str().unwrap().to_string();
    assert!(started["loginUrl"].as_str().unwrap().contains(&code));

    // Alice entered her password on Athion's page. Someone with no Flux session polls the code
    // where apps sign in.
    let res = server.post("/api/auth/sso/poll").json(&json!({ "code": code })).await;
    let signed_in_as = res.json::<Value>()["user"]["email"].clone();
    assert_eq!(
        (res.status_code(), signed_in_as.clone()),
        (StatusCode::FORBIDDEN, Value::Null),
        "a re-auth code signed someone in as {signed_in_as}"
    );
}
