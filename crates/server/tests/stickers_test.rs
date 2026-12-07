//! Stickers: the server's set (routes::stickers). Files judged by their bytes, the limits, names,
//! who may change the set, the event that keeps everyone's set current, and a sticker of another
//! server, which can't be sent or deleted here.

mod common;

use axum::http::StatusCode;
use axum_test::multipart::{MultipartForm, Part};
use axum_test::{TestResponse, TestServer};
use common::ws_helpers::{drain_messages, recv_json, send_json, start_server, ws_connect};
use serde_json::{json, Value};
use std::time::Duration;

// ── Images, made here ──

fn rgba(width: u32, height: u32, seed: u8) -> image::RgbaImage {
    image::RgbaImage::from_fn(width, height, |x, y| {
        image::Rgba([
            (x as u8).wrapping_mul(7) ^ seed,
            (y as u8).wrapping_mul(3),
            seed,
            255,
        ])
    })
}

fn encode(image: &image::RgbaImage, format: image::ImageFormat) -> Vec<u8> {
    let mut out = Vec::new();
    let image = if format == image::ImageFormat::Jpeg {
        image::DynamicImage::ImageRgb8(image::DynamicImage::ImageRgba8(image.clone()).to_rgb8())
    } else {
        image::DynamicImage::ImageRgba8(image.clone())
    };
    image
        .write_to(&mut std::io::Cursor::new(&mut out), format)
        .unwrap();
    out
}

fn png(width: u32, height: u32) -> Vec<u8> {
    encode(&rgba(width, height, 1), image::ImageFormat::Png)
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = (data.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut checked = kind.to_vec();
    checked.extend_from_slice(data);
    out.extend_from_slice(&crc32(&checked).to_be_bytes());
    out
}

/// The chunks of a PNG, as (kind, data).
fn chunks(png: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
    let mut at = 8;
    let mut out = Vec::new();
    while at + 8 <= png.len() {
        let len = u32::from_be_bytes(png[at..at + 4].try_into().unwrap()) as usize;
        let kind: [u8; 4] = png[at + 4..at + 8].try_into().unwrap();
        out.push((kind, png[at + 8..at + 8 + len].to_vec()));
        at += 12 + len;
    }
    out
}

/// A two-frame animated PNG: a PNG whose first frame older viewers show, and an `acTL` chunk.
fn apng(width: u32, height: u32) -> Vec<u8> {
    let frames = [
        encode(&rgba(width, height, 10), image::ImageFormat::Png),
        encode(&rgba(width, height, 200), image::ImageFormat::Png),
    ];
    let idat = |png: &[u8]| -> Vec<u8> {
        chunks(png)
            .into_iter()
            .filter(|(kind, _)| kind == b"IDAT")
            .flat_map(|(_, data)| data)
            .collect()
    };
    let fctl = |sequence: u32| {
        let mut data = sequence.to_be_bytes().to_vec();
        for value in [width, height, 0, 0] {
            data.extend_from_slice(&value.to_be_bytes());
        }
        data.extend_from_slice(&[0, 50, 0, 100, 0, 0]); // 50/100 s, no dispose, no blend
        data
    };
    let ihdr = &chunks(&frames[0])[0].1;
    let mut out = frames[0][..8].to_vec();
    out.extend(chunk(b"IHDR", ihdr));
    out.extend(chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]));
    out.extend(chunk(b"fcTL", &fctl(0)));
    out.extend(chunk(b"IDAT", &idat(&frames[0])));
    out.extend(chunk(b"fcTL", &fctl(1)));
    let mut fdat = 2u32.to_be_bytes().to_vec();
    fdat.extend(idat(&frames[1]));
    out.extend(chunk(b"fdAT", &fdat));
    out.extend(chunk(b"IEND", &[]));
    out
}

fn gif(width: u32, height: u32) -> Vec<u8> {
    encode(&rgba(width, height, 3), image::ImageFormat::Gif)
}

fn webp(width: u32, height: u32) -> Vec<u8> {
    encode(&rgba(width, height, 4), image::ImageFormat::WebP)
}

fn jpeg(width: u32, height: u32) -> Vec<u8> {
    encode(&rgba(width, height, 5), image::ImageFormat::Jpeg)
}

/// A PNG of `width` x `height` made at least `bytes` long by a text chunk (still a valid PNG).
fn padded_png(width: u32, height: u32, bytes: usize) -> Vec<u8> {
    let image = png(width, height);
    let iend = image.len() - 12;
    let mut out = image[..iend].to_vec();
    let mut text = b"Comment\0".to_vec();
    text.resize(bytes.saturating_sub(image.len()).max(16), b'x');
    out.extend(chunk(b"tEXt", &text));
    out.extend_from_slice(&image[iend..]);
    out
}

// ── The app ──

async fn upload(
    server: &TestServer,
    token: &str,
    name: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> String {
    let file = Part::bytes(bytes).file_name(name).mime_type(mime);
    let res = server
        .post("/api/upload")
        .authorization_bearer(token)
        .multipart(MultipartForm::new().add_part("file", file))
        .await;
    res.assert_status_ok();
    res.json::<Value>()["id"].as_str().unwrap().to_string()
}

async fn create(
    server: &TestServer,
    token: &str,
    server_id: &str,
    name: &str,
    attachment: &str,
) -> TestResponse {
    server
        .post(&format!("/api/servers/{server_id}/stickers"))
        .authorization_bearer(token)
        .json(&json!({ "name": name, "attachmentId": attachment }))
        .await
}

async fn list(server: &TestServer, token: &str, server_id: &str) -> Vec<Value> {
    server
        .get(&format!("/api/servers/{server_id}/stickers"))
        .authorization_bearer(token)
        .await
        .json()
}

fn error_of(res: &TestResponse) -> String {
    res.json::<Value>()["error"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

/// A server of "noah" (owner) with "tim" (a member): the server, and both tokens.
async fn community(pool: &sqlx::SqlitePool) -> (String, String, String) {
    let (noah, noah_token) = common::create_test_user(pool, "noah").await;
    let (tim, tim_token) = common::create_test_user(pool, "tim").await;
    let server_id = common::create_test_server(pool, &noah, "flux").await;
    common::add_member(pool, &tim, &server_id, "member").await;
    (server_id, noah_token, tim_token)
}

#[tokio::test]
async fn files_are_judged_by_their_bytes() {
    let (server, pool) = common::setup().await;
    let (server_id, noah, _) = community(&pool).await;

    // A PNG named and sent as a GIF is a PNG, and is served as one.
    let disguised = upload(&server, &noah, "wave.gif", "image/gif", png(160, 120)).await;
    let res = create(&server, &noah, &server_id, "wave", &disguised).await;
    res.assert_status(StatusCode::CREATED);
    let sticker: Value = res.json();
    assert_eq!(
        (
            &sticker["contentType"],
            &sticker["width"],
            &sticker["height"]
        ),
        (&json!("image/png"), &json!(160), &json!(120))
    );
    let served = server
        .get(&format!("/api/files/{disguised}/wave.gif"))
        .await;
    assert_eq!(served.header("content-type"), "image/png");

    // Animated PNG, GIF and WebP are stickers too.
    for (name, file, mime, expected) in [
        ("spin", apng(64, 64), "image/png", "image/png"),
        ("blink", gif(48, 32), "image/gif", "image/gif"),
        ("glow", webp(96, 96), "image/webp", "image/webp"),
    ] {
        let id = upload(&server, &noah, &format!("{name}.bin"), mime, file).await;
        let res = create(&server, &noah, &server_id, name, &id).await;
        res.assert_status(StatusCode::CREATED);
        assert_eq!(res.json::<Value>()["contentType"], expected, "{name}");
    }

    // A JPEG or an SVG isn't, whatever it is called.
    let photo = upload(&server, &noah, "photo.png", "image/png", jpeg(64, 64)).await;
    let res = create(&server, &noah, &server_id, "photo", &photo).await;
    res.assert_status(StatusCode::BAD_REQUEST);
    assert_eq!(error_of(&res), "Stickers are PNG, APNG, GIF or WebP images");
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>"#;
    let drawing = upload(&server, &noah, "drawing.png", "image/png", svg.to_vec()).await;
    create(&server, &noah, &server_id, "drawing", &drawing)
        .await
        .assert_status(StatusCode::BAD_REQUEST);

    let names: Vec<Value> = list(&server, &noah, &server_id)
        .await
        .into_iter()
        .map(|s| s["name"].clone())
        .collect();
    assert_eq!(
        names,
        vec![json!("wave"), json!("spin"), json!("blink"), json!("glow")],
        "in upload order"
    );
}

#[tokio::test]
async fn size_and_dimension_limits() {
    let (server, pool) = common::setup().await;
    let (server_id, noah, _) = community(&pool).await;

    let at_limit = upload(
        &server,
        &noah,
        "big.png",
        "image/png",
        padded_png(1024, 1024, 512 * 1024 - 64),
    )
    .await;
    create(&server, &noah, &server_id, "biggest", &at_limit)
        .await
        .assert_status(StatusCode::CREATED);

    let over = upload(
        &server,
        &noah,
        "huge.png",
        "image/png",
        padded_png(64, 64, 512 * 1024 + 1),
    )
    .await;
    let res = create(&server, &noah, &server_id, "huge", &over).await;
    res.assert_status(StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error_of(&res), "Stickers are 512 KB or smaller");

    for (width, height) in [(1025, 10), (10, 1025)] {
        let wide = upload(&server, &noah, "wide.png", "image/png", png(width, height)).await;
        let res = create(&server, &noah, &server_id, "wide", &wide).await;
        res.assert_status(StatusCode::BAD_REQUEST);
        assert_eq!(error_of(&res), "Stickers are at most 1024 pixels on a side");
    }

    // Someone else's upload can't be made a sticker.
    let (_, other) = common::create_test_user(&pool, "maya").await;
    let theirs = upload(&server, &other, "theirs.png", "image/png", png(32, 32)).await;
    create(&server, &noah, &server_id, "theirs", &theirs)
        .await
        .assert_status(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn names_are_checked_and_unique_whatever_their_case() {
    let (server, pool) = common::setup().await;
    let (server_id, noah, _) = community(&pool).await;
    let image = || png(32, 32);

    let first = upload(&server, &noah, "a.png", "image/png", image()).await;
    let res = create(&server, &noah, &server_id, "  Thumbs   up ", &first).await;
    res.assert_status(StatusCode::CREATED);
    assert_eq!(res.json::<Value>()["name"], "Thumbs up");

    for bad in ["", &"x".repeat(31), "no:colons", "dot.png"] {
        let id = upload(&server, &noah, "b.png", "image/png", image()).await;
        let res = create(&server, &noah, &server_id, bad, &id).await;
        res.assert_status(StatusCode::BAD_REQUEST);
        assert_eq!(
            error_of(&res),
            "Sticker names are 1 to 30 letters, numbers, spaces, - and _"
        );
    }
    let longest = upload(&server, &noah, "c.png", "image/png", image()).await;
    create(&server, &noah, &server_id, &"x".repeat(30), &longest)
        .await
        .assert_status(StatusCode::CREATED);

    let again = upload(&server, &noah, "d.png", "image/png", image()).await;
    let res = create(&server, &noah, &server_id, "THUMBS UP", &again).await;
    res.assert_status(StatusCode::CONFLICT);
    assert_eq!(error_of(&res), "There is already a sticker named THUMBS UP");

    // Renaming: to another's name in any case is refused, to its own in another case is fine.
    let other = create(&server, &noah, &server_id, "wave", &again)
        .await
        .json::<Value>();
    let path = format!(
        "/api/servers/{server_id}/stickers/{}",
        other["id"].as_str().unwrap()
    );
    server
        .patch(&path)
        .authorization_bearer(&noah)
        .json(&json!({ "name": "thumbs UP" }))
        .await
        .assert_status(StatusCode::CONFLICT);
    let renamed = server
        .patch(&path)
        .authorization_bearer(&noah)
        .json(&json!({ "name": "Wave" }))
        .await;
    renamed.assert_status_ok();
    assert_eq!(renamed.json::<Value>()["name"], "Wave");
}

#[tokio::test]
async fn admins_change_the_set_members_read_it() {
    let (server, pool) = common::setup().await;
    let (server_id, noah, tim) = community(&pool).await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;

    let theirs = upload(&server, &tim, "t.png", "image/png", png(32, 32)).await;
    create(&server, &tim, &server_id, "mine", &theirs)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    let id = upload(&server, &noah, "n.png", "image/png", png(32, 32)).await;
    let sticker = create(&server, &noah, &server_id, "wave", &id)
        .await
        .json::<Value>();
    let path = format!(
        "/api/servers/{server_id}/stickers/{}",
        sticker["id"].as_str().unwrap()
    );

    // Members read the set; outsiders don't.
    assert_eq!(list(&server, &tim, &server_id).await.len(), 1);
    assert_eq!(
        list(&server, &tim, &server_id).await[0]["uploaderUsername"],
        "noah"
    );
    server
        .get(&format!("/api/servers/{server_id}/stickers"))
        .authorization_bearer(&outsider)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    server
        .patch(&path)
        .authorization_bearer(&tim)
        .json(&json!({ "name": "nope" }))
        .await
        .assert_status(StatusCode::FORBIDDEN);
    server
        .delete(&path)
        .authorization_bearer(&tim)
        .await
        .assert_status(StatusCode::FORBIDDEN);

    // An admin who isn't the owner may.
    let tim_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'tim'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE memberships SET role = 'admin' WHERE user_id = ?")
        .bind(&tim_id)
        .execute(&pool)
        .await
        .unwrap();
    server
        .patch(&path)
        .authorization_bearer(&tim)
        .json(&json!({ "name": "hello" }))
        .await
        .assert_status_ok();
    server
        .delete(&path)
        .authorization_bearer(&tim)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert!(list(&server, &noah, &server_id).await.is_empty());
    server
        .delete(&path)
        .authorization_bearer(&tim)
        .await
        .assert_status(StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn another_servers_sticker_cant_be_sent_or_deleted_here() {
    let (base, pool) = start_server().await;
    let (server_id, noah, _) = community(&pool).await;
    let maya: String = common::create_test_user(&pool, "maya").await.0;
    let elsewhere = common::create_test_server(&pool, &maya, "elsewhere").await;
    let noah_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'noah'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    common::add_member(&pool, &noah_id, &elsewhere, "admin").await;
    let channel: String = sqlx::query_scalar("SELECT id FROM channels WHERE server_id = ?")
        .bind(&server_id)
        .fetch_one(&pool)
        .await
        .unwrap();

    // A sticker in "elsewhere", where noah is an admin too.
    let file = common::create_test_attachment(&pool, &noah_id, "x.png", "image/png").await;
    tokio::fs::write(format!("{}/{file}.png", common::UPLOAD_DIR), png(40, 40))
        .await
        .unwrap();
    let client = reqwest::Client::new();
    let theirs: Value = client
        .post(format!("{base}/api/servers/{elsewhere}/stickers"))
        .bearer_auth(&noah)
        .json(&json!({ "name": "theirs", "attachmentId": file }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let theirs_id = theirs["id"].as_str().unwrap().to_string();

    // Not through this server's path.
    let res = client
        .delete(format!(
            "{base}/api/servers/{server_id}/stickers/{theirs_id}"
        ))
        .bearer_auth(&noah)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let renamed = client
        .patch(format!(
            "{base}/api/servers/{server_id}/stickers/{theirs_id}"
        ))
        .bearer_auth(&noah)
        .json(&json!({ "name": "mine now" }))
        .send()
        .await
        .unwrap();
    assert_eq!(renamed.status(), StatusCode::NOT_FOUND);
    let still: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM stickers WHERE id = ? AND name = 'theirs'")
            .bind(&theirs_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(still, 1);

    // Nor sent in this server's channels, alone or under a reply quote, nor edited in.
    let mut ws = ws_connect(&base, &noah).await;
    drain_messages(&mut ws).await;
    send_json(
        &mut ws,
        &json!({"type": "join_channel", "channelId": channel}),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    for content in [
        format!("<sticker:{theirs_id}>"),
        format!("> @tim: hi\n<sticker:{theirs_id}>"),
    ] {
        send_json(
            &mut ws,
            &json!({"type": "send_message", "channelId": channel, "content": content}),
        )
        .await;
        let answer = recv_json(&mut ws).await.unwrap();
        assert_eq!(
            answer,
            json!({"type": "error", "message": "That sticker isn't in this server"})
        );
    }
    // Text that only mentions the token is ordinary text.
    send_json(&mut ws, &json!({"type": "send_message", "channelId": channel, "content": format!("look <sticker:{theirs_id}>")})).await;
    let message = recv_json(&mut ws).await.unwrap();
    assert_eq!(message["type"], "message");
    let message_id = message["message"]["id"].as_str().unwrap().to_string();
    send_json(&mut ws, &json!({"type": "edit_message", "messageId": message_id, "content": format!("<sticker:{theirs_id}>")})).await;
    assert_eq!(
        recv_json(&mut ws).await.unwrap()["message"],
        "That sticker isn't in this server"
    );

    // This server's own sticker goes out.
    let file = common::create_test_attachment(&pool, &noah_id, "y.png", "image/png").await;
    tokio::fs::write(format!("{}/{file}.png", common::UPLOAD_DIR), png(40, 40))
        .await
        .unwrap();
    let ours: Value = client
        .post(format!("{base}/api/servers/{server_id}/stickers"))
        .bearer_auth(&noah)
        .json(&json!({ "name": "ours", "attachmentId": file }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    drain_messages(&mut ws).await;
    let content = format!("> @tim: hi\n<sticker:{}>", ours["id"].as_str().unwrap());
    send_json(
        &mut ws,
        &json!({"type": "send_message", "channelId": channel, "content": content}),
    )
    .await;
    let sent = recv_json(&mut ws).await.unwrap();
    assert_eq!(
        (&sent["type"], &sent["message"]["content"]),
        (&json!("message"), &json!(content))
    );
    let stored: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE content LIKE '%<sticker:%'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(stored, 2, "the text one and ours");
}

#[tokio::test]
async fn every_member_hears_when_the_set_changes() {
    let (base, pool) = start_server().await;
    let (server_id, noah, tim) = community(&pool).await;
    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    let noah_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'noah'"#)
        .fetch_one(&pool)
        .await
        .unwrap();

    let mut tim_ws = ws_connect(&base, &tim).await;
    let mut noah_ws = ws_connect(&base, &noah).await;
    let mut outsider_ws = ws_connect(&base, &outsider).await;
    for ws in [&mut tim_ws, &mut noah_ws, &mut outsider_ws] {
        drain_messages(ws).await;
    }
    let changed = json!({ "type": "stickers_changed", "serverId": server_id });
    let heard = |events: Vec<Value>| {
        events
            .into_iter()
            .filter(|e| e["type"] == "stickers_changed")
            .collect::<Vec<_>>()
    };

    let file = common::create_test_attachment(&pool, &noah_id, "z.png", "image/png").await;
    tokio::fs::write(format!("{}/{file}.png", common::UPLOAD_DIR), png(40, 40))
        .await
        .unwrap();
    let client = reqwest::Client::new();
    let sticker: Value = client
        .post(format!("{base}/api/servers/{server_id}/stickers"))
        .bearer_auth(&noah)
        .json(&json!({ "name": "wave", "attachmentId": file }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let path = format!(
        "{base}/api/servers/{server_id}/stickers/{}",
        sticker["id"].as_str().unwrap()
    );
    assert_eq!(
        heard(drain_messages(&mut tim_ws).await),
        vec![changed.clone()],
        "upload"
    );
    assert_eq!(
        heard(drain_messages(&mut noah_ws).await),
        vec![changed.clone()],
        "the uploader's own app too"
    );

    client
        .patch(&path)
        .bearer_auth(&noah)
        .json(&json!({ "name": "hello" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        heard(drain_messages(&mut tim_ws).await),
        vec![changed.clone()],
        "rename"
    );

    client
        .delete(&path)
        .bearer_auth(&noah)
        .send()
        .await
        .unwrap();
    assert_eq!(
        heard(drain_messages(&mut tim_ws).await),
        vec![changed.clone()],
        "delete"
    );

    // A refused change says nothing; nor does anyone outside the server hear any of it.
    client
        .delete(&path)
        .bearer_auth(&noah)
        .send()
        .await
        .unwrap();
    assert!(heard(drain_messages(&mut tim_ws).await).is_empty());
    assert!(heard(drain_messages(&mut outsider_ws).await).is_empty());
}
