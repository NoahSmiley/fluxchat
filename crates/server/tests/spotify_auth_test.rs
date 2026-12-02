mod common;

use common::setup;

use axum::http::StatusCode;
use serde_json::json;


#[tokio::test]
async fn auth_info_no_spotify_account() {
    let (server, pool) = setup().await;

    let (_user_id, token) =
        common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/spotify/auth-info")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["linked"], false);
    assert!(body["displayName"].is_null());
}

#[tokio::test]
async fn auth_info_with_spotify_linked() {
    let (server, pool) = setup().await;

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;
    common::link_spotify_account(&pool, &user_id, "SpotifyUser").await;

    let res = server
        .get("/api/spotify/auth-info")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["linked"], true);
    assert_eq!(body["displayName"], "SpotifyUser");
}

#[tokio::test]
async fn oauth_callback_escapes_the_reflected_error() {
    let (server, _pool) = setup().await;

    let res = server
        .get("/api/spotify/callback")
        .add_query_param("error", "<script>alert(1)</script>")
        .await;

    res.assert_status_ok();
    let page = res.text();
    assert!(!page.contains("<script>alert(1)</script>"), "{page}");
    assert!(page.contains("&lt;script&gt;alert(1)&lt;/script&gt;"), "{page}");
}

#[tokio::test]
async fn init_auth_returns_state_and_redirect() {
    let (server, pool) = setup().await;

    let (_user_id, token) =
        common::create_test_user(&pool, "alice").await;

    let res = server
        .post("/api/spotify/init-auth")
        .authorization_bearer(&token)
        .json(&json!({ "codeVerifier": "test-verifier-string" }))
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert!(body["state"].as_str().is_some());
    assert!(!body["state"].as_str().unwrap().is_empty());
    assert!(body["redirectUri"].as_str().is_some());
    assert!(!body["redirectUri"].as_str().unwrap().is_empty());
}

#[tokio::test]
async fn init_auth_cleans_previous_entries() {
    let (server, pool) = setup().await;

    let (_user_id, token) =
        common::create_test_user(&pool, "alice").await;

    // First call
    let res = server
        .post("/api/spotify/init-auth")
        .authorization_bearer(&token)
        .json(&json!({ "codeVerifier": "verifier-one" }))
        .await;

    res.assert_status_ok();
    let body1: serde_json::Value = res.json();
    let state1 = body1["state"].as_str().unwrap().to_string();

    // Second call should still work (old entry cleaned)
    let res = server
        .post("/api/spotify/init-auth")
        .authorization_bearer(&token)
        .json(&json!({ "codeVerifier": "verifier-two" }))
        .await;

    res.assert_status_ok();
    let body2: serde_json::Value = res.json();
    let state2 = body2["state"].as_str().unwrap().to_string();

    // States should be different (new nonce each time)
    assert_ne!(state1, state2);
}

#[tokio::test]
async fn unlink_spotify() {
    let (server, pool) = setup().await;

    let (user_id, token) =
        common::create_test_user(&pool, "alice").await;
    common::link_spotify_account(&pool, &user_id, "SpotifyUser").await;

    // Verify linked
    let res = server
        .get("/api/spotify/auth-info")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["linked"], true);

    // Unlink
    let res = server
        .post("/api/spotify/unlink")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["success"], true);

    // Verify unlinked
    let res = server
        .get("/api/spotify/auth-info")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["linked"], false);
}

#[tokio::test]
async fn unlink_spotify_no_account() {
    let (server, pool) = setup().await;

    let (_user_id, token) =
        common::create_test_user(&pool, "alice").await;

    // Unlink when not linked should still succeed (idempotent)
    let res = server
        .post("/api/spotify/unlink")
        .authorization_bearer(&token)
        .await;

    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    assert_eq!(body["success"], true);
}

#[tokio::test]
async fn get_token_not_linked() {
    let (server, pool) = setup().await;

    let (_user_id, token) =
        common::create_test_user(&pool, "alice").await;

    let res = server
        .get("/api/spotify/token")
        .authorization_bearer(&token)
        .await;

    res.assert_status(StatusCode::UNAUTHORIZED);
    let body: serde_json::Value = res.json();
    assert_eq!(body["error"], "Spotify not linked");
}
