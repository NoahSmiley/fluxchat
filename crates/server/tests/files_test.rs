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

/// Video players on Apple platforms (AVFoundation, under the iPhone app and WebKit on a Mac) fetch
/// a file in byte ranges, and play nothing from a server that won't answer them.
#[tokio::test]
async fn a_file_is_served_in_the_byte_ranges_asked_for() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let bytes: Vec<u8> = (0u8..100).collect();
    let id = upload(&server, &token, "clip.mp4", "video/mp4", bytes.clone())
        .await
        .json::<Value>()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let url = format!("/api/files/{id}/clip.mp4");

    // Whole: its length, and word that ranges are taken.
    let res = server.get(&url).await;
    res.assert_status_ok();
    assert_eq!(res.as_bytes().as_ref(), &bytes[..]);
    assert_eq!(res.header("content-length"), "100");
    assert_eq!(res.header("accept-ranges"), "bytes");

    // The first two bytes: what AVFoundation asks before anything else.
    let res = server.get(&url).add_header("range", "bytes=0-1").await;
    res.assert_status(StatusCode::PARTIAL_CONTENT);
    assert_eq!(res.as_bytes().as_ref(), &bytes[0..2]);
    assert_eq!(res.header("content-range"), "bytes 0-1/100");
    assert_eq!(res.header("content-length"), "2");
    assert_eq!(res.header("content-type"), "video/mp4");

    // From the middle to the end, and the last few.
    let res = server.get(&url).add_header("range", "bytes=40-").await;
    res.assert_status(StatusCode::PARTIAL_CONTENT);
    assert_eq!(res.as_bytes().as_ref(), &bytes[40..]);
    assert_eq!(res.header("content-range"), "bytes 40-99/100");
    let res = server.get(&url).add_header("range", "bytes=-5").await;
    assert_eq!(res.as_bytes().as_ref(), &bytes[95..]);
    assert_eq!(res.header("content-range"), "bytes 95-99/100");

    // Past the end: nothing, and how long the file is.
    let res = server.get(&url).add_header("range", "bytes=100-").await;
    res.assert_status(StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(res.header("content-range"), "bytes */100");

    // Several at once: the whole file, which a server may always send instead.
    let res = server.get(&url).add_header("range", "bytes=0-1,5-6").await;
    res.assert_status_ok();
    assert_eq!(res.as_bytes().as_ref(), &bytes[..]);
}

/// A `width` x `height` image in `format`.
fn image_bytes(width: u32, height: u32, format: image::ImageFormat) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(width, height, image::Rgb([40, 120, 200]))
        .write_to(&mut out, format)
        .unwrap();
    out.into_inner()
}

/// `jpeg` with an EXIF block saying it is stored on its side (orientation 6: turn 90 degrees
/// clockwise to show it), as phones write their upright photos.
fn on_its_side(jpeg: Vec<u8>) -> Vec<u8> {
    let tiff: &[u8] = &[
        b'M', b'M', 0, 42, 0, 0, 0, 8, // big-endian TIFF header, first IFD at 8
        0, 1, // one entry
        0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, // Orientation, SHORT, 1 value: 6
        0, 0, 0, 0, // no next IFD
    ];
    let payload: Vec<u8> = [b"Exif\0\0".as_slice(), tiff].concat();
    let len = u16::try_from(payload.len() + 2).unwrap().to_be_bytes();
    [&jpeg[..2], &[0xFF, 0xE1], &len[..], &payload, &jpeg[2..]].concat()
}

#[tokio::test]
async fn an_image_upload_records_the_size_it_is_shown_at() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    let wide = upload(
        &server,
        &token,
        "wide.png",
        "image/png",
        image_bytes(30, 20, image::ImageFormat::Png),
    )
    .await;
    let wide: Value = wide.json();
    assert_eq!((&wide["width"], &wide["height"]), (&json!(30), &json!(20)));

    let photo = on_its_side(image_bytes(30, 20, image::ImageFormat::Jpeg));
    let upright: Value = upload(&server, &token, "photo.jpg", "image/jpeg", photo)
        .await
        .json();
    assert_eq!(
        (&upright["width"], &upright["height"]),
        (&json!(20), &json!(30))
    );

    let stored: (Option<i64>, Option<i64>) =
        sqlx::query_as("SELECT width, height FROM attachments WHERE id = ?")
            .bind(upright["id"].as_str().unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(stored, (Some(20), Some(30)));

    // Anything else, or an image that can't be read, has no size.
    for (name, mime, bytes) in [
        ("notes.txt", "text/plain", b"notes".to_vec()),
        ("broken.png", "image/png", b"not a png".to_vec()),
    ] {
        let body: Value = upload(&server, &token, name, mime, bytes).await.json();
        assert!(
            body.get("width").is_none() && body.get("height").is_none(),
            "{name}: {body}"
        );
    }
}

/// A photo-like JPEG: gradients and noise, at quality 95.
fn photo_jpeg(width: u32, height: u32) -> Vec<u8> {
    let image = image::RgbImage::from_fn(width, height, |x, y| {
        let noise = ((x * 7919 + y * 104_729) % 23) as u8;
        image::Rgb([
            (x * 255 / width) as u8 ^ noise,
            (y * 255 / height) as u8,
            ((x + y) % 256) as u8,
        ])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 95)
        .encode_image(&image)
        .unwrap();
    out.into_inner()
}

/// Uploads `bytes` as `name` and returns the address it is served at.
async fn uploaded(server: &TestServer, token: &str, name: &str, bytes: Vec<u8>) -> String {
    let mime = match name.rsplit('.').next() {
        Some("jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        _ => "text/plain",
    };
    let body: Value = upload(server, token, name, mime, bytes).await.json();
    format!("/api/files/{}/{name}", body["id"].as_str().unwrap())
}

/// The body of a GET of `url`.
async fn fetched(server: &TestServer, url: &str) -> Vec<u8> {
    server.get(url).await.as_bytes().to_vec()
}

/// A photo in chat is asked for at the width it is shown (`?w=`, device pixels): it comes as a
/// smaller JPEG, rounded up to a width the server serves, made once and kept. Without `w` (the
/// image viewer, Open original, saving it) it is the file as uploaded.
#[tokio::test]
async fn a_photo_comes_at_the_width_it_is_shown() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let original = photo_jpeg(1600, 1200);
    let url = uploaded(&server, &token, "beach.jpg", original.clone()).await;

    let res = server.get(&format!("{url}?w=400")).await;
    res.assert_status_ok();
    assert_eq!(res.header("content-type"), "image/jpeg");
    let forever = "public, max-age=31536000, immutable";
    assert_eq!(res.header("cache-control"), forever);
    let scaled = res.as_bytes().to_vec();
    assert!(scaled.len() * 4 < original.len(), "{}", scaled.len());
    let shown = image::load_from_memory(&scaled).unwrap();
    assert_eq!((shown.width(), shown.height()), (480, 360));
    // Kept: the same copy again, and for any width that rounds to it.
    assert_eq!(fetched(&server, &format!("{url}?w=480")).await, scaled);

    assert_eq!(fetched(&server, &url).await, original);
}

/// What scaling can't make smaller or would spoil comes as it was uploaded: an animated GIF, a
/// photo already narrower than asked, a file that isn't an image.
#[tokio::test]
async fn what_scaling_cant_shrink_comes_whole() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;

    // Two frames: header, screen (1x1, no table), two image blocks, trailer.
    let frame = [0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4C, 0x01, 0];
    let mut gif = b"GIF89a\x01\0\x01\0\0\0\0".to_vec();
    gif.extend_from_slice(&frame);
    gif.extend_from_slice(&frame);
    gif.push(0x3B);
    // 300 wide, asked for at 300: rounded up to 320, wider than the photo.
    for (name, bytes, w) in [
        ("party.gif", gif, 64),
        ("small.jpg", photo_jpeg(300, 200), 300),
        ("notes.txt", b"not a picture".to_vec(), 64),
    ] {
        let url = uploaded(&server, &token, name, bytes.clone()).await;
        let res = server.get(&format!("{url}?w={w}")).await;
        res.assert_status_ok();
        assert_eq!(res.as_bytes().to_vec(), bytes, "{name}");
    }
}

/// `jpeg` with `segments` (marker byte and body) put just before its image data, after its
/// frame header, as some cameras and editors write metadata.
fn before_scan(jpeg: Vec<u8>, segments: &[(u8, Vec<u8>)]) -> Vec<u8> {
    // Walk the segments from SOI to the start of scan (FF DA).
    let mut at = 2;
    while jpeg[at + 1] != 0xDA {
        at += 2 + usize::from(u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]));
    }
    let mut out = jpeg[..at].to_vec();
    for (marker, body) in segments {
        out.extend_from_slice(&[0xFF, *marker]);
        out.extend_from_slice(&u16::try_from(body.len() + 2).unwrap().to_be_bytes());
        out.extend_from_slice(body);
    }
    out.extend_from_slice(&jpeg[at..]);
    out
}

/// A photo whose markers run on well past the part read for its size is read whole: its EXIF
/// orientation, 180 KB in, still turns it.
#[tokio::test]
async fn a_photo_with_long_metadata_is_still_shown_upright() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let exif = on_its_side(image_bytes(30, 20, image::ImageFormat::Jpeg));
    // The APP1 segment on_its_side added, moved behind 180 KB of padding.
    let app1_len = usize::from(u16::from_be_bytes([exif[4], exif[5]]));
    let app1 = exif[6..4 + app1_len].to_vec();
    let plain = [&exif[..2], &exif[4 + app1_len..]].concat();
    let padding = vec![0x55; 60_000];
    let photo = before_scan(
        plain,
        &[
            (0xEF, padding.clone()),
            (0xEF, padding.clone()),
            (0xEF, padding),
            (0xE1, app1),
        ],
    );
    assert!(photo.len() > 180_000);
    let body: Value = upload(&server, &token, "long.jpg", "image/jpeg", photo)
        .await
        .json();
    assert_eq!((&body["width"], &body["height"]), (&json!(20), &json!(30)));
}

#[tokio::test]
async fn images_uploaded_before_sizes_were_recorded_get_theirs() {
    let pool = common::setup_test_db().await;
    let (user_id, _) = common::create_test_user(&pool, "alice").await;
    let id = common::create_test_attachment(&pool, &user_id, "old.png", "image/png").await;
    let missing = common::create_test_attachment(&pool, &user_id, "gone.png", "image/png").await;
    std::fs::create_dir_all(common::UPLOAD_DIR).unwrap();
    let path = format!("{}/{id}.png", common::UPLOAD_DIR);
    std::fs::write(&path, image_bytes(64, 48, image::ImageFormat::Png)).unwrap();

    let filled = flux_server::routes::files::fill_in_image_sizes(&pool, common::UPLOAD_DIR)
        .await
        .unwrap();
    std::fs::remove_file(&path).unwrap();

    assert_eq!(filled, 1);
    let size = |id: String| {
        let pool = pool.clone();
        async move {
            sqlx::query_as::<_, (Option<i64>, Option<i64>)>(
                "SELECT width, height FROM attachments WHERE id = ?",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(size(id).await, (Some(64), Some(48)));
    // Its file is gone: no size, and it's tried again at the next start.
    assert_eq!(size(missing).await, (None, None));
}

/// The fill measures images a few hundred at a time: every one is recorded, however many.
#[tokio::test]
async fn the_fill_records_every_image_however_many() {
    let pool = common::setup_test_db().await;
    let (user_id, _) = common::create_test_user(&pool, "alice").await;
    std::fs::create_dir_all(common::UPLOAD_DIR).unwrap();
    let png = image_bytes(7, 5, image::ImageFormat::Png);
    let mut paths = Vec::new();
    for n in 0..450 {
        let id =
            common::create_test_attachment(&pool, &user_id, &format!("{n}.png"), "image/png").await;
        let path = format!("{}/{id}.png", common::UPLOAD_DIR);
        std::fs::write(&path, &png).unwrap();
        paths.push(path);
    }

    let filled = flux_server::routes::files::fill_in_image_sizes(&pool, common::UPLOAD_DIR)
        .await
        .unwrap();
    for path in paths {
        std::fs::remove_file(path).unwrap();
    }

    assert_eq!(filled, 450);
    let wrong: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM attachments WHERE width IS NOT 7 OR height IS NOT 5",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(wrong, 0);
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
