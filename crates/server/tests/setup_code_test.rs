//! Joining with a setup code (crates/server/src/routes/auth/setup_code.rs): the code signs in
//! through Athion with the app secret; the pass it brings approves setting up the DM keys once,
//! for the session the code started only, and nothing else.

mod common;

use axum::{
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use axum_test::TestServer;
use flux_server::config::Config;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

/// What the app keeps: the pass and the password token. Only their hashes travel at sign-in.
const PASS: &str = "the-pass-only-the-app-holds";
const PASSWORD_TOKEN: &str = "the-password-token-only-the-app-holds";

fn hex(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Athion's setup code API: answers only Flux's app secret. 482913057612 is RayRayD's open code;
/// codes 1..., 2... and 3... were used, have expired, or come past the hour's budget; others
/// don't exist. A password token is usable until `chosen` is set.
#[derive(Clone, Default)]
struct Athion {
    redeemed: Arc<Mutex<Vec<Value>>>,
    asked: Arc<Mutex<Vec<Value>>>,
    chosen: Arc<Mutex<bool>>,
}

fn from_flux(headers: &HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok()) == Some(&format!("Bearer {}", common::ATHION_APP_SECRET))
}

impl Athion {
    async fn serve(&self) -> String {
        let (redeem, password) = (self.clone(), self.clone());
        let app = Router::new()
            .route(
                "/api/auth/setup-code/redeem",
                post(move |headers: HeaderMap, Json(body): Json<Value>| {
                    redeem.redeemed.lock().unwrap().push(body.clone());
                    async move {
                        if !from_flux(&headers) {
                            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Only the app's own server can redeem a code." })));
                        }
                        let code = body["code"].as_str().unwrap_or_default();
                        let refuse = |status, reason| (status, Json(json!({ "error": "no", "reason": reason })));
                        match code.as_bytes().first() {
                            _ if code == "482913057612" => (
                                StatusCode::OK,
                                Json(json!({ "email": "  Riley@Example.com ", "displayName": "RayRayD", "username": "rayrayd", "passwordToken": true })),
                            ),
                            Some(b'1') => refuse(StatusCode::GONE, "used"),
                            Some(b'2') => refuse(StatusCode::GONE, "expired"),
                            Some(b'3') => refuse(StatusCode::TOO_MANY_REQUESTS, "busy"),
                            _ => refuse(StatusCode::NOT_FOUND, "invalid"),
                        }
                    }
                }),
            )
            .route(
                "/api/auth/setup-code/password",
                post(move |headers: HeaderMap, Json(body): Json<Value>| {
                    password.asked.lock().unwrap().push(body.clone());
                    let usable = !*password.chosen.lock().unwrap() && body["passwordToken"] == json!(hex(PASSWORD_TOKEN));
                    async move {
                        if !from_flux(&headers) {
                            return Err(StatusCode::UNAUTHORIZED);
                        }
                        Ok(Json(json!({ "usable": usable })))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }
}

async fn setup(athion: &Athion, config: Config) -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    let config = Config { athion_url: athion.serve().await, ..config };
    (common::serve(pool.clone(), config), pool)
}

async fn redeem(server: &TestServer, code: &str) -> (StatusCode, Value) {
    let res = server
        .post("/api/auth/setup-code")
        .json(&json!({ "code": code, "pass": hex(PASS), "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    (res.status_code(), res.json())
}

/// RayRayD, signed in with the code: their session token.
async fn signed_in(server: &TestServer) -> String {
    let (status, body) = redeem(server, "4829 1305 7612").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["token"].as_str().unwrap().to_string()
}

fn backup(expected: i64, key: u64) -> Value {
    common::as_computer(json!({
        "expectedVersion": expected, "publicKey": common::public_key(key), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": format!("ring-{key}"), "pastPublicKeys": [],
    }))
}

/// Asks for the code's approval of the change `body` is, with `pass`.
async fn approve(server: &TestServer, token: &str, body: &Value, pass: &str) -> (StatusCode, Value) {
    let mut ask = common::binding_for(body);
    ask["pass"] = json!(pass);
    let res = server.post("/api/auth/setup-code/approve").authorization_bearer(token).json(&ask).await;
    (res.status_code(), res.json())
}

async fn put(server: &TestServer, token: &str, body: &Value, grant: &str) -> StatusCode {
    common::bind(server, token, body).await;
    server
        .put("/api/users/me/dm-key-backup")
        .authorization_bearer(token)
        .add_header("x-flux-reauth", grant.to_string())
        .json(body)
        .await
        .status_code()
}

async fn passes(pool: &sqlx::SqlitePool) -> Vec<(String, String)> {
    sqlx::query_as("SELECT user_id, pass_hash FROM setup_passes").fetch_all(pool).await.unwrap()
}

#[tokio::test]
async fn a_code_signs_in_with_no_browser_and_no_password() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let res = server
        .post("/api/auth/setup-code")
        .json(&json!({ "code": "4829-1305 7612", "pass": hex(PASS), "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    res.assert_status_ok();
    let cookie = res.header("set-cookie");
    let body: Value = res.json();
    let token = body["token"].as_str().unwrap();
    assert!(cookie.to_str().unwrap().starts_with(&format!("better-auth.session_token={token};")));
    assert_eq!(body["user"]["email"], "riley@example.com");
    assert_eq!(body["user"]["username"], "RayRayD");
    assert_eq!(body["passwordToken"], true);

    // Athion was asked with the app secret, for the code's digits and the token's hash only.
    assert_eq!(
        athion.redeemed.lock().unwrap().clone(),
        [json!({ "code": "482913057612", "passwordToken": hex(PASSWORD_TOKEN) })]
    );
    // The session works, as any sign-in's, and the account signs in through Athion.
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(token).await.json();
    assert_eq!(session["user"]["email"], "riley@example.com");
    let user_id = session["user"]["id"].as_str().unwrap().to_string();
    let linked: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "account" WHERE userId = ? AND providerId = 'athion'"#)
        .bind(&user_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(linked, 1);
    // Only the pass's hash is kept, for this session.
    assert_eq!(passes(&pool).await, [(user_id, hex(PASS))]);
    let bound: String = sqlx::query_scalar(r#"SELECT s.token FROM setup_passes p JOIN "session" s ON s.id = p.session_id"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(bound, token);

    // Signing in again finds the same account.
    let again = signed_in(&server).await;
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(&again).await.json();
    assert_eq!(session["user"]["username"], "RayRayD");
}

#[tokio::test]
async fn a_code_athion_turns_down_says_what_to_do() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    for (code, status, message) in [
        ("1111 1111 1111", StatusCode::GONE, "That code was already used. Ask for a new one."),
        ("2222 2222 2222", StatusCode::GONE, "That code has expired. Ask for a new one."),
        ("3333 3333 3333", StatusCode::TOO_MANY_REQUESTS, "Too many tries. Try again later."),
        ("9999 9999 9999", StatusCode::NOT_FOUND, "That code isn't right. Check it and try again."),
    ] {
        let (got, body) = redeem(&server, code).await;
        assert_eq!((got, body["error"].as_str().unwrap()), (status, message), "{code}");
        assert!(body.get("token").is_none());
    }
    assert_eq!(athion.redeemed.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn what_isnt_a_code_never_reaches_athion() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    for code in ["4829 1305 761", "4829 1305 76120", "4829 1305 761O", ""] {
        assert_eq!(redeem(&server, code).await.0, StatusCode::NOT_FOUND, "{code:?}");
    }
    let bad_hash = server
        .post("/api/auth/setup-code")
        .json(&json!({ "code": "482913057612", "pass": PASS, "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    assert_eq!(bad_hash.status_code(), StatusCode::BAD_REQUEST);
    assert!(athion.redeemed.lock().unwrap().is_empty());
}

#[tokio::test]
async fn codes_need_the_app_secret_athion_takes() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, Config { athion_app_secret: None, ..common::test_config() }).await;
    assert_eq!(redeem(&server, "4829 1305 7612").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(athion.redeemed.lock().unwrap().is_empty());

    let wrong = Config { athion_app_secret: Some("another-secret-0123456789abcdef0123".into()), ..common::test_config() };
    let (server, _) = setup(&athion, wrong).await;
    let (status, body) = redeem(&server, "4829 1305 7612").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(body.get("token").is_none());
}

#[tokio::test]
async fn one_address_gets_five_tries_a_minute() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    for _ in 0..5 {
        assert_eq!(redeem(&server, "9999 9999 9999").await.0, StatusCode::NOT_FOUND);
    }
    // The right code too: the address's tries are used up.
    assert_eq!(redeem(&server, "4829 1305 7612").await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(athion.redeemed.lock().unwrap().len(), 5);
}

#[tokio::test]
async fn the_code_approves_setting_up_for_its_session_until_the_account_is_set_up() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;

    let (status, body) = approve(&server, &token, &backup(0, 1), PASS).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], "complete");
    let first = body["grant"].as_str().unwrap().to_string();
    // A grant that ran out while the key was being saved is given again without asking.
    let (status, body) = approve(&server, &token, &backup(0, 1), PASS).await;
    assert_eq!(status, StatusCode::OK);
    let grant = body["grant"].as_str().unwrap().to_string();
    assert_ne!(grant, first);
    // It is the grant Athion's approval would give: for this setup, to this key.
    assert_eq!(put(&server, &token, &backup(0, 2), &grant).await, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &token, &backup(0, 1), &grant).await, StatusCode::OK);

    // Set up, the pass approves nothing, and is gone.
    let (status, _) = approve(&server, &token, &backup(0, 1), PASS).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(passes(&pool).await.is_empty());
}

#[tokio::test]
async fn a_stolen_session_without_the_pass_approves_nothing() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;

    // The session's own token, with no pass, or with what the server keeps (the pass's hash).
    for pass in ["", "guess", &hex(PASS)] {
        let (status, _) = approve(&server, &token, &backup(0, 1), pass).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{pass:?}");
    }
    // Another session of the same account, even with the pass: the code started only one.
    let user_id: String = sqlx::query_scalar("SELECT user_id FROM setup_passes").fetch_one(&pool).await.unwrap();
    let other = flux_server::auth::create_session(&pool, &user_id).await.unwrap();
    assert_eq!(approve(&server, &other, &backup(0, 1), PASS).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put(&server, &token, &backup(0, 1), "").await, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn the_pass_never_approves_removing_a_computer_or_starting_over() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;
    let mut remove = backup(0, 1);
    remove["removeDevices"] = json!(["laptop"]);
    remove["expectedVersion"] = json!(1);
    let mut start_over = backup(1, 2);
    start_over["signOutOthers"] = json!(true);
    for body in [remove, start_over] {
        let (status, answer) = approve(&server, &token, &body, PASS).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{}", common::binding_for(&body));
        assert!(answer.get("grant").is_none());
    }
}

#[tokio::test]
async fn a_pass_lapses_after_thirty_days_and_goes_with_its_session() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;
    sqlx::query("UPDATE setup_passes SET expires_at = ?")
        .bind((chrono::Utc::now() - chrono::Duration::seconds(1)).to_rfc3339())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(approve(&server, &token, &backup(0, 1), PASS).await.0, StatusCode::FORBIDDEN);

    let token = signed_in(&server).await;
    assert_eq!(passes(&pool).await.len(), 1, "an expired pass is cleared when the next is kept");
    server.post("/api/auth/sign-out").authorization_bearer(&token).await;
    assert!(passes(&pool).await.is_empty());
}

#[tokio::test]
async fn the_app_asks_whether_its_password_token_still_works() {
    let athion = Athion::default();
    let (server, _) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;
    let ask = |hash: String| {
        server
            .post("/api/auth/setup-code/password")
            .authorization_bearer(&token)
            .json(&json!({ "passwordToken": hash }))
    };
    assert_eq!(ask(hex(PASSWORD_TOKEN)).await.json::<Value>(), json!({ "usable": true }));
    *athion.chosen.lock().unwrap() = true;
    assert_eq!(ask(hex(PASSWORD_TOKEN)).await.json::<Value>(), json!({ "usable": false }));
    assert_eq!(ask("not a hash".into()).await.status_code(), StatusCode::BAD_REQUEST);
    // Only the hash went to Athion, and only from a signed-in session.
    assert!(athion.asked.lock().unwrap().iter().all(|b| b["passwordToken"] != json!(PASSWORD_TOKEN)));
    let anonymous = server.post("/api/auth/setup-code/password").json(&json!({ "passwordToken": hex(PASSWORD_TOKEN) })).await;
    assert_eq!(anonymous.status_code(), StatusCode::UNAUTHORIZED);
}
