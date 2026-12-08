//! What answers carry whatever the route: CORS for the desktop app, brotli for JSON.

mod common;

use axum::{routing::get, Router};
use axum_test::TestServer;
use common::ws_helpers::start_server;
use flux_server::config::Config;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

#[tokio::test]
async fn only_the_desktop_app_may_read_responses() {
    let origins = Config::default().cors_origins;
    let router = Router::new()
        .route("/api/ping", get(|| async { "pong" }))
        .layer(flux_server::cors::layer(&origins));
    let app = TestServer::new(router).unwrap();
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        let res = app.get("/api/ping").add_header("origin", origin).await;
        assert_eq!(res.header("access-control-allow-origin"), origin);
        assert_eq!(res.header("access-control-allow-credentials"), "true");
    }
    let res = app
        .get("/api/ping")
        .add_header("origin", "https://evil.example")
        .await;
    assert!(res.maybe_header("access-control-allow-origin").is_none());
}

/// The desktop app is cross-origin to the API: a request with the approval for a DM key change
/// goes through a preflight that must allow its header.
#[tokio::test]
async fn the_desktop_app_may_send_a_key_change_approval() {
    let origins = Config::default().cors_origins;
    let router = Router::new()
        .route("/api/ping", axum::routing::put(|| async { "pong" }))
        .layer(flux_server::cors::layer(&origins));
    let app = TestServer::new(router).unwrap();
    let res = app
        .method(axum::http::Method::OPTIONS, "/api/ping")
        .add_header("origin", "tauri://localhost")
        .add_header("access-control-request-method", "PUT")
        .add_header(
            "access-control-request-headers",
            "authorization,content-type,x-flux-reauth",
        )
        .await;
    let allowed = res.header("access-control-allow-headers");
    let allowed = allowed.to_str().unwrap();
    for header in ["authorization", "content-type", "x-flux-reauth"] {
        assert!(allowed.contains(header), "{header} not in {allowed}");
    }
}

/// A webview keeps a preflight's answer for two hours (WebView2's most; WebKit's is ten
/// minutes), not five seconds: reading a channel again doesn't ask again first.
#[tokio::test]
async fn a_preflight_is_kept_for_two_hours() {
    let origins = Config::default().cors_origins;
    let router = Router::new()
        .route("/api/ping", get(|| async { "pong" }))
        .layer(flux_server::cors::layer(&origins));
    let app = TestServer::new(router).unwrap();
    let res = app
        .method(axum::http::Method::OPTIONS, "/api/ping")
        .add_header("origin", "tauri://localhost")
        .add_header("access-control-request-method", "GET")
        .add_header("access-control-request-headers", "authorization")
        .await;
    assert_eq!(res.header("access-control-max-age"), "7200");
    // Not for anyone else.
    let res = app
        .method(axum::http::Method::OPTIONS, "/api/ping")
        .add_header("origin", "https://evil.example")
        .add_header("access-control-request-method", "GET")
        .await;
    assert!(res.maybe_header("access-control-allow-origin").is_none());
}

/// JSON answers go out brotli-compressed to clients that accept it (the desktop
/// webviews over TLS), and unchanged to those that don't.
#[tokio::test]
async fn json_is_compressed_only_for_clients_that_accept_brotli() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let server_id = common::create_test_server(&pool, &user_id, "TestServer").await;
    // A list big enough to be worth compressing (over 1 KB).
    for i in 0..20 {
        common::create_text_channel(&pool, &server_id, &format!("channel-{i}")).await;
    }
    let path = format!("/api/servers/{server_id}/channels");

    let res = server
        .get(&path)
        .authorization_bearer(&token)
        .add_header("accept-encoding", "gzip, deflate, br")
        .await;
    res.assert_status_ok();
    assert_eq!(res.header("content-encoding"), "br");

    let res = server.get(&path).authorization_bearer(&token).await;
    res.assert_status_ok();
    assert!(res.maybe_header("content-encoding").is_none());
    assert_eq!(res.json::<Vec<serde_json::Value>>().len(), 21);
}

/// The WebSocket upgrade passes the compression layer untouched.
#[tokio::test]
async fn gateway_upgrade_is_not_compressed() {
    let (base, pool) = start_server().await;
    let (_user_id, token) = common::create_test_user(&pool, "alice").await;
    let url = format!("{}/gateway?token={token}", base.replace("http://", "ws://"));
    let mut request = url.into_client_request().unwrap();
    request.headers_mut().insert(
        "accept-encoding",
        HeaderValue::from_static("gzip, deflate, br"),
    );

    let (_ws, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert!(response.headers().get("content-encoding").is_none());
}
