mod common;

use axum::http::StatusCode;
use serde_json::{json, Value};

#[tokio::test]
async fn a_public_key_is_stored_and_handed_out() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let path = format!("/api/users/{user_id}/public-key");

    let body: Value = server.get(&path).authorization_bearer(&token).await.json();
    assert!(body["publicKey"].is_null());

    server
        .put("/api/users/me/public-key")
        .authorization_bearer(&token)
        .json(&json!({ "publicKey": common::public_key(0) }))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    let body: Value = server.get(&path).authorization_bearer(&token).await.json();
    assert_eq!(body["publicKey"], common::public_key(0));
}

#[tokio::test]
async fn get_public_key_user_not_found() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/users/nonexistent-user-id/public-key")
        .authorization_bearer(&token)
        .await;
    res.assert_status(StatusCode::NOT_FOUND);
    assert_eq!(res.json::<Value>()["error"], "User not found");
}
