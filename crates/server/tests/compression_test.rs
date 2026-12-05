mod common;

use common::ws_helpers::start_server;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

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
    request
        .headers_mut()
        .insert("accept-encoding", HeaderValue::from_static("gzip, deflate, br"));

    let (_ws, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert!(response.headers().get("content-encoding").is_none());
}
