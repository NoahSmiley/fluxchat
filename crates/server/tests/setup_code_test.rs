//! Joining with a setup code (crates/server/src/routes/auth/setup_code.rs): the code signs in
//! through Athion with the app secret, and approves nothing else: setting up the DM keys needs the
//! Athion password the member chooses in Flux (routes/auth/password.rs).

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

/// What the app keeps: the password token. Only its hash travels at sign-in.
const PASSWORD_TOKEN: &str = "the-password-token-only-the-app-holds";
/// What apps before the password sent besides: a pass whose hash approved setting up.
const OLD_APPS_PASS: &str = "the-pass-only-the-app-holds";

fn hex(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Athion's setup code API: answers only Flux's app secret. 482913057612 is RayRayD's open code,
/// 555566667777 Maya's (maya@test.com); asked for an `email`, a code works only if it is that
/// account's. 666600001111 is RayRayD's too, but answered whatever the email, as a confused Athion
/// would. Codes 1..., 2... and 3... were used, have expired, or come past the hour's budget; others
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
                        let whose = |email: &str| body.get("email").is_none_or(|asked| asked.as_str() == Some(email));
                        let rayrayd = || (
                            StatusCode::OK,
                            Json(json!({ "email": "  Riley@Example.com ", "displayName": "RayRayD", "username": "rayrayd", "passwordToken": true })),
                        );
                        match code.as_bytes().first() {
                            _ if code == "482913057612" && whose("riley@example.com") => rayrayd(),
                            _ if code == "666600001111" => rayrayd(),
                            _ if code == "555566667777" && whose("maya@test.com") => (
                                StatusCode::OK,
                                Json(json!({ "email": "maya@test.com", "displayName": "Maya", "username": "maya", "passwordToken": true })),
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
        .json(&json!({ "code": code, "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    (res.status_code(), res.json())
}

/// RayRayD, signed in with the code: their session token.
async fn signed_in(server: &TestServer) -> String {
    let (status, body) = redeem(server, "4829 1305 7612").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["token"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn a_code_signs_in_with_no_browser_and_no_password() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let res = server
        .post("/api/auth/setup-code")
        .json(&json!({ "code": "4829-1305 7612", "passwordToken": hex(PASSWORD_TOKEN) }))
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
        .json(&json!({ "code": "482913057612", "passwordToken": PASSWORD_TOKEN }))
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

/// A code signs in and nothing more: an app from before the password still sends a pass, which
/// is ignored and kept nowhere; there is no pass approval any more, and setting up the DM keys
/// needs a confirmation like any account's.
#[tokio::test]
async fn a_code_approves_no_key_change() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let res = server
        .post("/api/auth/setup-code")
        .json(&json!({ "code": "4829 1305 7612", "pass": hex(OLD_APPS_PASS), "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    res.assert_status_ok();
    let token = res.json::<Value>()["token"].as_str().unwrap().to_string();
    let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM setup_passes").fetch_one(&pool).await.unwrap();
    assert_eq!(kept, 0);
    let approve = json!({ "action": "setup", "keyId": "k".repeat(43), "pass": OLD_APPS_PASS });
    let res = server.post("/api/auth/setup-code/approve").authorization_bearer(&token).json(&approve).await;
    assert_eq!(res.status_code(), StatusCode::NOT_FOUND);
    let first = common::as_computer(json!({
        "expectedVersion": 0, "publicKey": common::public_key(1), "sealedKey": "c2VhbGVk",
        "deviceKeys": {}, "data": "ring-1", "pastPublicKeys": [],
    }));
    common::bind(&server, &token, &first).await;
    let res = server.put("/api/users/me/dm-key-backup").authorization_bearer(&token).json(&first).await;
    assert_eq!((res.status_code(), res.json::<Value>()["reauth"].clone()), (StatusCode::FORBIDDEN, json!(true)));
}

/// How many sessions this server has.
async fn sessions(pool: &sqlx::SqlitePool) -> i64 {
    sqlx::query_scalar(r#"SELECT COUNT(*) FROM "session""#).fetch_one(pool).await.unwrap()
}

/// A member signed in already, with no password and no password token (they joined in Flux before
/// it kept one), types a new code from the owner: Athion is asked to spend it for the session's own
/// account only, with the commitment to the app's new token. It signs nobody in, and another
/// account's code is a wrong code: Maya stays Maya.
#[tokio::test]
async fn a_signed_in_member_redeems_a_new_code_for_their_own_account_only() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let (_, maya) = common::create_test_user(&pool, "maya").await;
    let before = sessions(&pool).await;
    let claim = |code: &str| {
        server
            .post("/api/auth/setup-code/claim")
            .authorization_bearer(&maya)
            .json(&json!({ "code": code, "passwordToken": hex(PASSWORD_TOKEN) }))
    };

    let res = claim("5555-6666 7777").await;
    res.assert_status_ok();
    assert!(res.maybe_header("set-cookie").is_none());
    assert_eq!(res.json::<Value>(), json!({ "passwordToken": true }));
    assert_eq!(
        athion.redeemed.lock().unwrap().last().cloned().unwrap(),
        json!({ "code": "555566667777", "passwordToken": hex(PASSWORD_TOKEN), "email": "maya@test.com" })
    );
    assert_eq!(sessions(&pool).await, before, "nobody is signed in");

    // RayRayD's code, typed in Maya's session.
    let res = claim("4829 1305 7612").await;
    assert_eq!(
        (res.status_code(), res.json::<Value>()["error"].clone()),
        (StatusCode::NOT_FOUND, json!("That code isn't right. Check it and try again."))
    );
    assert!(res.maybe_header("set-cookie").is_none());
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(&maya).await.json();
    assert_eq!(session["user"]["email"], "maya@test.com");
    assert_eq!(sessions(&pool).await, before);

    // An Athion that answers for another account than the session's is taken for a broken one.
    assert_eq!(claim("6666 0000 1111").await.status_code(), StatusCode::BAD_GATEWAY);
    assert_eq!(sessions(&pool).await, before);

    // Without a session, or with what isn't a code or a commitment, Athion isn't asked.
    let asked = athion.redeemed.lock().unwrap().len();
    let anonymous = server
        .post("/api/auth/setup-code/claim")
        .json(&json!({ "code": "555566667777", "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    assert_eq!(anonymous.status_code(), StatusCode::UNAUTHORIZED);
    assert_eq!(claim("5555 6666 777").await.status_code(), StatusCode::NOT_FOUND);
    let raw_token = server
        .post("/api/auth/setup-code/claim")
        .authorization_bearer(&maya)
        .json(&json!({ "code": "555566667777", "passwordToken": PASSWORD_TOKEN }))
        .await;
    assert_eq!(raw_token.status_code(), StatusCode::BAD_REQUEST);
    assert_eq!(athion.redeemed.lock().unwrap().len(), asked);

    // Its tries are the address's, as signing in with a code counts them: five a minute.
    assert_eq!(claim("5555 6666 7777").await.status_code(), StatusCode::TOO_MANY_REQUESTS);
}

/// A code typed while signed in is for the session's account as one typed at sign-in is:
/// RayRayD, signed in with a code before (Flux 0.7), claims a new one and stays signed in as they were.
#[tokio::test]
async fn a_code_claimed_while_signed_in_keeps_the_session_as_it_was() {
    let athion = Athion::default();
    let (server, pool) = setup(&athion, common::test_config()).await;
    let token = signed_in(&server).await;
    let before = sessions(&pool).await;
    let res = server
        .post("/api/auth/setup-code/claim")
        .authorization_bearer(&token)
        .json(&json!({ "code": "4829 1305 7612", "passwordToken": hex(PASSWORD_TOKEN) }))
        .await;
    res.assert_status_ok();
    assert_eq!(res.json::<Value>(), json!({ "passwordToken": true }));
    assert_eq!(athion.redeemed.lock().unwrap().last().unwrap()["email"], "riley@example.com");
    assert_eq!(sessions(&pool).await, before);
    let session: Value = server.get("/api/auth/get-session").authorization_bearer(&token).await.json();
    assert_eq!(session["user"]["username"], "RayRayD");
}
