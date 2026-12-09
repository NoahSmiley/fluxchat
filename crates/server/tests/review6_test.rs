//! Review 6 of the DM keys (2026-12-07, cleanup 42ff062a). Each test states what the design
//! promises and FAILS while the problem is there. Nothing here changes the server. Approvals are
//! confirmations with the Athion password now (routes/auth/password.rs `confirm`), counted as the
//! approvals they replace were.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use common::athion::{self, Account, Athion};
use flux_server::config::Config;
use serde_json::{json, Value};

/// The server with the approval limits as deployed (config.rs), everything else as in tests, on
/// an Athion where Alice has her password.
async fn deployed_limits() -> (TestServer, sqlx::SqlitePool, Athion) {
    let athion = Athion::serve(vec![Account::new("alice")]).await;
    let pool = common::setup_test_db().await;
    let deployed = Config::default();
    let config = Config {
        athion_url: athion.url.clone(),
        approval_starts_per_minute: deployed.approval_starts_per_minute,
        approval_starts_by_others_per_minute: deployed.approval_starts_by_others_per_minute,
        approval_starts_per_user_per_minute: deployed.approval_starts_per_user_per_minute,
        approval_starts_reserved_per_minute: deployed.approval_starts_reserved_per_minute,
        ..common::test_config()
    };
    (common::serve(pool.clone(), config), pool, athion)
}

fn key(n: u64) -> String {
    common::public_key(n)
}

/// Confirms the change `binding` names with the password of `whose` (common::athion).
async fn start(server: &TestServer, token: &str, whose: &str, binding: &Value) -> StatusCode {
    server
        .post("/api/auth/password/confirm")
        .authorization_bearer(token.to_string())
        .json(&json!({ "authKey": athion::auth_key(whose), "binding": binding }))
        .await
        .status_code()
}

/// R6-4. The day the update comes, Alice's account isn't set up yet, and setting up needs a fresh
/// approval. Every session of an account that isn't set up counts as "another session", and all
/// of those share one budget of 6 a minute: a stolen session token that tries a password every
/// ten seconds (each counted, right or wrong) keeps Alice's own computer from ever confirming.
/// (Until she sets up, that same token can upload a key of its own as her current key, as 0.6
/// allowed.) Failed then: 429.
#[tokio::test]
async fn review6_a_stolen_session_cant_hold_off_setting_up() {
    let (server, pool, _athion) = deployed_limits().await;
    let (alice, mac) = common::create_test_user(&pool, "alice").await;
    let thief = flux_server::auth::create_session(&pool, &alice).await.unwrap();
    // Each computer says which computer it is on every start (touch_device), before anything else.
    server.put("/api/users/me/dm-devices/alice-mac-000000").authorization_bearer(&mac).await.assert_status(StatusCode::NO_CONTENT);
    let anything = json!({ "action": "setup", "keyId": common::key_id(&key(9)) });
    for _ in 0..Config::default().approval_starts_by_others_per_minute {
        assert_eq!(start(&server, &thief, "guess", &anything).await, StatusCode::UNAUTHORIZED);
    }
    let setup = json!({ "action": "setup", "keyId": common::key_id(&key(1)) });
    assert_eq!(start(&server, &mac, "alice", &setup).await, StatusCode::OK, "Alice's Mac can't confirm setting up");
}

/// R6-5. Alice's laptop is stolen; she has no recovery key and no other computer, so she starts
/// over on a new computer, which is locked (no version seals it): it is "another session". The
/// thief signs in to Flux in the laptop's browser (one click while Athion is signed in there) and
/// tries passwords with that session: the other sessions' shared 6 a minute are the thief's,
/// and Alice's start over, the only way to cut the laptop off, never goes. Failed then: 429.
#[tokio::test]
async fn review6_a_stolen_session_cant_hold_off_starting_over() {
    let (server, pool, _athion) = deployed_limits().await;
    let (alice, laptop) = common::create_test_user(&pool, "alice").await;
    // Set up from the laptop, the backup key sealed for it.
    let mut first = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": key(1), "sealedKey": "c2VhbGVk",
        "deviceKeys": { "test-computer-00": "c2VhbGVk" }, "data": "ring", "pastPublicKeys": [],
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
    server.put("/api/users/me/dm-devices/alice-new-pc-000").authorization_bearer(&new_pc).await.assert_status(StatusCode::NO_CONTENT);
    let anything = json!({ "action": "start-over", "keyId": common::key_id(&key(9)) });
    for _ in 0..Config::default().approval_starts_by_others_per_minute {
        assert_eq!(start(&server, &thief, "guess", &anything).await, StatusCode::UNAUTHORIZED);
    }
    let start_over = json!({ "action": "start-over", "keyId": common::key_id(&key(2)) });
    assert_eq!(start(&server, &new_pc, "alice", &start_over).await, StatusCode::OK, "Alice's new computer can't confirm starting over");
}
