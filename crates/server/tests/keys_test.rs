mod common;

use common::setup;

use axum::http::StatusCode;
use serde_json::json;

#[tokio::test]
async fn set_public_key() {
    let (server, pool) = setup().await;

    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .put("/api/users/me/public-key")
        .authorization_bearer(&token)
        .json(&json!({ "publicKey": "dGVzdC1wdWJsaWMta2V5LWJhc2U2NA==" }))
        .await;

    res.assert_status(StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn get_public_key_existing() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    // Set the public key first
    server
        .put("/api/users/me/public-key")
        .authorization_bearer(&token)
        .json(&json!({ "publicKey": "dGVzdC1wdWJsaWMta2V5LWJhc2U2NA==" }))
        .await
        .assert_status(StatusCode::NO_CONTENT);

    // Now retrieve it
    let res = server
        .get(&format!("/api/users/{}/public-key", user_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["publicKey"], "dGVzdC1wdWJsaWMta2V5LWJhc2U2NA==");
}

#[tokio::test]
async fn get_public_key_not_set() {
    let (server, pool) = setup().await;

    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .get(&format!("/api/users/{}/public-key", user_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["publicKey"].is_null());
}

#[tokio::test]
async fn get_public_key_user_not_found() {
    let (server, pool) = setup().await;

    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/users/nonexistent-user-id/public-key")
        .authorization_bearer(&token)
        .await;

    res.assert_status(StatusCode::NOT_FOUND);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "User not found");
}
