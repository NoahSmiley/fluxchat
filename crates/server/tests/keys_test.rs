mod common;

use common::setup;

use axum::http::StatusCode;
use serde_json::json;


#[tokio::test]
async fn set_public_key() {
    let (server, pool) = setup().await;

    let (_, token) =
        common::create_test_user(&pool, "alice").await;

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

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;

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

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;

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

    let (_, token) =
        common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/users/nonexistent-user-id/public-key")
        .authorization_bearer(&token)
        .await;

    res.assert_status(StatusCode::NOT_FOUND);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "User not found");
}

#[tokio::test]
async fn store_server_key() {
    let (server, pool) = setup().await;

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;

    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;

    let res = server
        .post(&format!("/api/servers/{}/keys", server_id))
        .authorization_bearer(&token)
        .json(&json!({
            "encryptedKey": "encrypted-group-key-base64",
            "senderId": user_id
        }))
        .await;

    res.assert_status(StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn store_server_key_not_member() {
    let (server, pool) = setup().await;

    let (owner_id, _) =
        common::create_test_user(&pool, "owner").await;
    let (outsider_id, outsider_token) =
        common::create_test_user(&pool, "outsider").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;

    let res = server
        .post(&format!("/api/servers/{}/keys", server_id))
        .authorization_bearer(&outsider_token)
        .json(&json!({
            "encryptedKey": "encrypted-group-key-base64",
            "senderId": outsider_id
        }))
        .await;

    res.assert_status(StatusCode::FORBIDDEN);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Not a member");
}

#[tokio::test]
async fn get_my_server_key_exists() {
    let (server, pool) = setup().await;

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;

    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;

    // Store a key first
    server
        .post(&format!("/api/servers/{}/keys", server_id))
        .authorization_bearer(&token)
        .json(&json!({
            "encryptedKey": "encrypted-group-key-base64",
            "senderId": user_id
        }))
        .await
        .assert_status(StatusCode::NO_CONTENT);

    // Now retrieve it
    let res = server
        .get(&format!("/api/servers/{}/keys/me", server_id))
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["encryptedKey"], "encrypted-group-key-base64");
    assert_eq!(body["senderId"], user_id);
}

/// The sender of a wrapped key is whoever stored it. Clients use it to find the
/// public key to unwrap with, so it can't be taken from the request (the web
/// client sends its public key in that field).
#[tokio::test]
async fn wrapped_keys_record_the_caller_as_sender() {
    let (server, pool) = setup().await;
    let (owner_id, owner_token) = common::create_test_user(&pool, "owner").await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;
    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;

    server
        .post(&format!("/api/servers/{server_id}/keys"))
        .authorization_bearer(&owner_token)
        .json(&json!({ "encryptedKey": "own", "senderId": "BASE64PUBLICKEY==" }))
        .await
        .assert_status(StatusCode::NO_CONTENT);
    server
        .post(&format!("/api/servers/{server_id}/keys/{member_id}"))
        .authorization_bearer(&owner_token)
        .json(&json!({ "encryptedKey": "for-member", "senderId": member_id }))
        .await
        .assert_status(StatusCode::NO_CONTENT);

    for (token, key) in [(&owner_token, "own"), (&member_token, "for-member")] {
        let body: serde_json::Value = server
            .get(&format!("/api/servers/{server_id}/keys/me"))
            .authorization_bearer(token)
            .await
            .json();
        assert_eq!(body["encryptedKey"], key);
        assert_eq!(body["senderId"], owner_id);
    }
}

#[tokio::test]
async fn share_server_key_with_member() {
    let (server, pool) = setup().await;

    let (owner_id, owner_token) =
        common::create_test_user(&pool, "owner").await;
    let (member_id, _) =
        common::create_test_user(&pool, "member").await;

    let server_id = common::create_test_server(&pool, &owner_id, "TestServer").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;

    let res = server
        .post(&format!(
            "/api/servers/{}/keys/{}",
            server_id, member_id
        ))
        .authorization_bearer(&owner_token)
        .json(&json!({
            "encryptedKey": "wrapped-key-for-member",
            "senderId": owner_id
        }))
        .await;

    res.assert_status(StatusCode::NO_CONTENT);
}
