//! Review 6 of the DM keys (2026-12-07, cleanup 42ff062a). Each test states what the design
//! promises and FAILS while the problem is there. Nothing here changes the server.

mod common;

use axum::{http::HeaderMap, http::StatusCode, routing::post, Json, Router};
use axum_test::TestServer;
use flux_server::config::Config;
use serde_json::{json, Value};

/// Athion's initiate, as it answers Flux's server: a re-auth code, echoed as such, for a request
/// with Flux's app secret. Nothing here approves anything: the tests are about starting one.
async fn athion() -> String {
    let app = Router::new().route(
        "/api/auth/ide/initiate",
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            let secret = headers.get("authorization").and_then(|v| v.to_str().ok())
                == Some(&format!("Bearer {}", common::ATHION_APP_SECRET));
            if !secret {
                return Err(StatusCode::UNAUTHORIZED);
            }
            Ok(Json(json!({
                "code": "reauth-c0de", "expiresAt": "2030-01-01T00:00:00Z",
                "reauth": { "app": "flux", "action": body["reauth"]["action"] },
            })))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// The server with the approval limits as deployed (config.rs), everything else as in tests.
async fn deployed_limits() -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    let deployed = Config::default();
    let config = Config {
        athion_url: athion().await,
        approval_starts_per_minute: deployed.approval_starts_per_minute,
        approval_starts_by_others_per_minute: deployed.approval_starts_by_others_per_minute,
        approval_starts_per_user_per_minute: deployed.approval_starts_per_user_per_minute,
        approval_starts_reserved_per_minute: deployed.approval_starts_reserved_per_minute,
        ..common::test_config()
    };
    (common::serve(pool.clone(), config), pool)
}

fn key(n: u64) -> String {
    common::public_key(n)
}

async fn start(server: &TestServer, token: &str, binding: &Value) -> StatusCode {
    server
        .post("/api/auth/sso/reauth/start")
        .authorization_bearer(token.to_string())
        .json(binding)
        .await
        .status_code()
}

/// R6-4. The day the update comes, Alice's account isn't set up yet, and setting up needs a fresh
/// approval. Every session of an account that isn't set up counts as "another session", and all
/// of those share one budget of 6 a minute: a stolen session token that starts an approval every
/// ten seconds keeps Alice's own computer from ever starting hers. (Until she sets up, that same
/// token can upload a key of its own as her current key, as 0.6 allowed.) Fails today: 429.
#[tokio::test]
async fn review6_a_stolen_session_cant_hold_off_setting_up() {
    let (server, pool) = deployed_limits().await;
    let (alice, mac) = common::create_test_user(&pool, "alice").await;
    let thief = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    // Each computer says which computer it is on every start (touch_device), before anything else.
    server.put("/api/users/me/dm-devices/alice-mac").authorization_bearer(&mac).await.assert_status(StatusCode::NO_CONTENT);
    let anything = json!({ "action": "setup", "keyId": common::key_id(&key(9)) });
    for _ in 0..Config::default().approval_starts_by_others_per_minute {
        assert_eq!(start(&server, &thief, &anything).await, StatusCode::OK);
    }
    let setup = json!({ "action": "setup", "keyId": common::key_id(&key(1)) });
    assert_eq!(start(&server, &mac, &setup).await, StatusCode::OK, "Alice's Mac can't start the approval to set up");
}

/// R6-5. Alice's laptop is stolen; she has no recovery key and no other computer, so she starts
/// over on a new computer, which is locked (no version seals it): it is "another session". The
/// thief signs in to Flux in the laptop's browser (one click while Athion is signed in there) and
/// starts approvals with that session: the other sessions' shared 6 a minute are the thief's,
/// and Alice's start over, the only way to cut the laptop off, never starts. Fails today: 429.
#[tokio::test]
async fn review6_a_stolen_session_cant_hold_off_starting_over() {
    let (server, pool) = deployed_limits().await;
    let (alice, laptop) = common::create_test_user(&pool, "alice").await;
    // Set up from the laptop, the backup key sealed for it.
    let mut first = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": key(1), "sealedKey": "c2VhbGVk",
        "deviceKeys": { "test-computer": "c2VhbGVk" }, "data": "ring", "pastPublicKeys": [],
    }));
    common::bind(&server, &laptop, &first).await;
    let grant = common::grant_for(&server, &laptop, &first).await;
    first["expectedVersion"] = json!(0);
    let res = server.put("/api/users/me/dm-key-backup").authorization_bearer(&laptop)
        .add_header("x-flux-reauth", grant).json(&first).await;
    res.assert_status_ok();
    // The thief's fresh sign-in on the laptop, and Alice's new computer, signed in and locked.
    let thief = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    let new_pc = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    server.put("/api/users/me/dm-devices/alice-new-pc").authorization_bearer(&new_pc).await.assert_status(StatusCode::NO_CONTENT);
    let anything = json!({ "action": "start-over", "keyId": common::key_id(&key(9)) });
    for _ in 0..Config::default().approval_starts_by_others_per_minute {
        assert_eq!(start(&server, &thief, &anything).await, StatusCode::OK);
    }
    let start_over = json!({ "action": "start-over", "keyId": common::key_id(&key(2)) });
    assert_eq!(start(&server, &new_pc, &start_over).await, StatusCode::OK, "Alice's new computer can't start the approval to start over");
}
