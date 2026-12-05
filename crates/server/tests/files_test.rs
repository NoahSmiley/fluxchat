//! Uploads, the files they become, and link previews.

mod common;

use axum::http::StatusCode;
use axum_test::multipart::{MultipartForm, Part};
use axum_test::{TestResponse, TestServer};
use flux_server::config::Config;
use serde_json::{json, Value};

/// Uploads `bytes` as a file called `name`.
async fn upload(
    server: &TestServer,
    token: &str,
    name: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> TestResponse {
    let file = Part::bytes(bytes).file_name(name).mime_type(mime);
    server
        .post("/api/upload")
        .authorization_bearer(token)
        .multipart(MultipartForm::new().add_part("file", file))
        .await
}

/// The app with `max_upload_bytes`, and a user's token.
async fn with_limit(max_upload_bytes: u64) -> (TestServer, String) {
    let pool = common::setup_test_db().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let config = Config {
        max_upload_bytes,
        ..common::test_config()
    };
    (common::serve(pool, config), token)
}

#[tokio::test]
async fn an_upload_is_served_back_by_its_id() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    let res = upload(
        &server,
        &token,
        "serve.txt",
        "text/plain",
        b"serve me".to_vec(),
    )
    .await;
    res.assert_status_ok();
    let body: Value = res.json();
    assert_eq!(
        (&body["filename"], &body["contentType"], &body["size"]),
        (&json!("serve.txt"), &json!("text/plain"), &json!(8))
    );

    // No session needed.
    let res = server
        .get(&format!(
            "/api/files/{}/serve.txt",
            body["id"].as_str().unwrap()
        ))
        .await;
    res.assert_status_ok();
    assert_eq!(res.as_bytes().as_ref(), b"serve me");
    assert!(res
        .header("content-disposition")
        .to_str()
        .unwrap()
        .starts_with("attachment"));

    // Media are shown, not downloaded.
    let image = upload(
        &server,
        &token,
        "photo.png",
        "image/png",
        b"fake image data".to_vec(),
    )
    .await
    .json::<Value>();
    let res = server
        .get(&format!(
            "/api/files/{}/photo.png",
            image["id"].as_str().unwrap()
        ))
        .await;
    assert_eq!(res.header("content-disposition"), "inline");

    let res = server.get("/api/files/nonexistent-id/foo.txt").await;
    res.assert_status(StatusCode::NOT_FOUND);
    assert_eq!(res.json::<Value>()["error"], "File not found");
}

#[tokio::test]
async fn uploads_need_a_session_and_a_file() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    let file = Part::bytes(b"data".to_vec()).file_name("test.txt");
    server
        .post("/api/upload")
        .multipart(MultipartForm::new().add_part("file", file))
        .await
        .assert_status(StatusCode::UNAUTHORIZED);

    let res = server
        .post("/api/upload")
        .authorization_bearer(&token)
        .multipart(MultipartForm::new())
        .await;
    res.assert_status(StatusCode::BAD_REQUEST);
    assert_eq!(res.json::<Value>()["error"], "No file provided");
}

#[tokio::test]
async fn upload_file_too_large() {
    let (server, token) = with_limit(100).await;
    let res = upload(
        &server,
        &token,
        "big.bin",
        "application/octet-stream",
        vec![0; 200],
    )
    .await;
    res.assert_status(StatusCode::PAYLOAD_TOO_LARGE);
    assert!(res.json::<Value>()["error"]
        .as_str()
        .unwrap()
        .contains("too large"));
}

#[tokio::test]
async fn uploads_are_limited_by_max_upload_bytes_not_the_json_body_limit() {
    let (server, token) = with_limit(12 * 1024 * 1024).await;

    // Larger than the 10 MB limit on other request bodies.
    let size = 11 * 1024 * 1024;
    let res = upload(
        &server,
        &token,
        "big.bin",
        "application/octet-stream",
        vec![7; size],
    )
    .await;
    res.assert_status_ok();
    let body: Value = res.json();
    assert_eq!(body["size"], size);
    let stored = format!(
        "{}/{}.bin",
        common::UPLOAD_DIR,
        body["id"].as_str().unwrap()
    );
    assert_eq!(std::fs::metadata(&stored).unwrap().len(), size as u64);
    std::fs::remove_file(stored).unwrap();

    // Other routes keep the smaller limit.
    server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": "x".repeat(size) }))
        .await
        .assert_status(StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn link_previews_need_a_session_and_a_url() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    server
        .get("/api/link-preview?url=https://example.com")
        .await
        .assert_status(StatusCode::UNAUTHORIZED);
    for path in ["/api/link-preview", "/api/link-preview?url="] {
        let res = server.get(path).authorization_bearer(&token).await;
        res.assert_status(StatusCode::BAD_REQUEST);
        assert_eq!(res.json::<Value>()["error"], "Missing url parameter");
    }
}

/// Embeds cached as earlier versions stored them are served from the cache.
#[tokio::test]
async fn link_preview_returns_cached() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let embed = json!({
        "url": "https://example.com/page",
        "kind": "link",
        "provider": {"name": "example.com"},
        "title": "Cached Title",
        "description": "Cached desc",
        "thumbnail": {"id": "abc", "url": "https://img.example.com/og.jpg", "width": 80, "height": 80}
    });
    sqlx::query("INSERT INTO link_previews (url, fetched_at, data) VALUES (?, ?, ?)")
        .bind("https://example.com/page")
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(embed.to_string())
        .execute(&pool)
        .await
        .unwrap();

    let res = server
        .get("/api/link-preview?url=https%3A%2F%2Fexample.com%2Fpage")
        .authorization_bearer(&token)
        .await;
    res.assert_status_ok();
    assert_eq!(res.json::<Value>(), embed);
}
