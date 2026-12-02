use axum::{routing::get, Router};
use axum_test::TestServer;
use flux_server::config::Config;

fn app() -> TestServer {
    let origins = Config::default().cors_origins;
    let router = Router::new()
        .route("/api/ping", get(|| async { "pong" }))
        .layer(flux_server::cors::layer(&origins));
    TestServer::new(router).unwrap()
}

#[tokio::test]
async fn the_desktop_app_may_read_responses() {
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        let res = app().get("/api/ping").add_header("origin", origin).await;
        assert_eq!(res.header("access-control-allow-origin"), origin);
        assert_eq!(res.header("access-control-allow-credentials"), "true");
    }
}

#[tokio::test]
async fn other_websites_may_not() {
    let res = app()
        .get("/api/ping")
        .add_header("origin", "https://evil.example")
        .await;
    assert!(res.maybe_header("access-control-allow-origin").is_none());
}
