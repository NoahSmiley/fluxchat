mod common;

use axum::{
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use axum_test::TestServer;
use flux_server::{config::Config, routes};
use serde_json::{json, Value};

const ATHION_TOKEN: &str = "athion-token";

/// A stand-in for Athion's IDE sign-in API. Poll code "pending" has not been
/// approved yet; any other code has.
async fn mock_athion() -> String {
    let app = Router::new()
        .route(
            "/api/auth/ide/initiate",
            post(|| async {
                Json(json!({ "code": "abc123", "expiresAt": "2030-01-01T00:00:00Z" }))
            }),
        )
        .route(
            "/api/auth/ide/poll",
            post(|Json(body): Json<Value>| async move {
                if body["code"] == "pending" {
                    Json(json!({ "status": "pending" }))
                } else {
                    Json(json!({ "status": "complete", "token": ATHION_TOKEN }))
                }
            }),
        )
        .route(
            "/api/auth/ide/me",
            get(|headers: HeaderMap| async move {
                let authorized = headers.get("authorization").and_then(|v| v.to_str().ok())
                    == Some(&format!("Bearer {ATHION_TOKEN}"));
                if !authorized {
                    return Err(StatusCode::UNAUTHORIZED);
                }
                Ok(Json(
                    json!({ "email": "  Jane@Example.com ", "displayName": "Jane Doe" }),
                ))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

async fn setup() -> (TestServer, sqlx::SqlitePool) {
    let pool = common::setup_test_db().await;
    let config = Config {
        athion_url: mock_athion().await,
        ..common::test_config()
    };
    let server = TestServer::new(routes::build_router(common::test_state(
        pool.clone(),
        config,
    )))
    .unwrap();
    (server, pool)
}

async fn count(pool: &sqlx::SqlitePool, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

#[tokio::test]
async fn initiate_returns_a_login_url() {
    let (server, _pool) = setup().await;
    let body: Value = server.post("/api/auth/sso/initiate").await.json();
    assert_eq!(body["code"], "abc123");
    assert_eq!(body["expiresAt"], "2030-01-01T00:00:00Z");
    assert!(body["loginUrl"]
        .as_str()
        .unwrap()
        .ends_with("/auth/ide-login?code=abc123&app=flux"));
}

#[tokio::test]
async fn poll_passes_through_pending_status() {
    let (server, _pool) = setup().await;
    let res = server
        .post("/api/auth/sso/poll")
        .json(&json!({ "code": "pending" }))
        .await;
    res.assert_status_ok();
    assert_eq!(res.json::<Value>(), json!({ "status": "pending" }));
}

#[tokio::test]
async fn first_sign_in_provisions_the_user_and_a_server() {
    let (server, pool) = setup().await;

    let res = server
        .post("/api/auth/sso/poll")
        .json(&json!({ "code": "ok" }))
        .await;
    res.assert_status_ok();
    let cookie = res.header("set-cookie");
    let body: Value = res.json();
    let token = body["token"].as_str().unwrap();
    assert!(cookie
        .to_str()
        .unwrap()
        .starts_with(&format!("better-auth.session_token={token};")));
    assert_eq!(body["user"]["email"], "jane@example.com");
    assert_eq!(body["user"]["username"], "JaneDoe");

    // The first user founds the default server, with #general and a Lobby room.
    let user_id = body["user"]["id"].as_str().unwrap();
    let role: String = sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ?")
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(role, "owner");
    let channels: Vec<String> = sqlx::query_scalar("SELECT name FROM channels ORDER BY position")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(channels, ["general", "Lobby"]);

    // The session works for the API.
    let session: Value = server
        .get("/api/auth/get-session")
        .authorization_bearer(token)
        .await
        .json();
    assert_eq!(session["user"]["id"], user_id);

    // Signing in again reuses the account.
    let again: Value = server
        .post("/api/auth/sso/poll")
        .json(&json!({ "code": "ok" }))
        .await
        .json();
    assert_eq!(again["user"]["id"], user_id);
    assert_ne!(again["token"], body["token"]);
    assert_eq!(count(&pool, r#"SELECT COUNT(*) FROM "user""#).await, 1);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM servers").await, 1);
    assert_eq!(
        count(
            &pool,
            r#"SELECT COUNT(*) FROM "account" WHERE providerId = 'athion'"#
        )
        .await,
        1
    );
}

#[tokio::test]
async fn later_users_join_the_existing_server() {
    let (server, pool) = setup().await;
    let (owner_id, _) = common::create_test_user(&pool, "owner").await;
    let server_id = common::create_test_server(&pool, &owner_id, "Home").await;

    let body: Value = server
        .post("/api/auth/sso/poll")
        .json(&json!({ "code": "ok" }))
        .await
        .json();

    let (joined, role): (String, String) =
        sqlx::query_as("SELECT server_id, role FROM memberships WHERE user_id = ?")
            .bind(body["user"]["id"].as_str().unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((joined, role.as_str()), (server_id, "member"));
}
