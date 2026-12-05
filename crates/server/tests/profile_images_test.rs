//! Avatars and profile headers are kept as files and handed out as absolute URLs
//! (crates/server/src/profile_images.rs).

mod common;

use axum::http::StatusCode;
use common::ws_helpers::{drain_messages, start_server, ws_connect};
use flux_server::profile_images;
use serde_json::{json, Value};

/// A 1x1 PNG, and a pixel as a GIF, with the names their SHA-256 gives them (from Python's
/// hashlib).
const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_NAME: &str = "497790947d4666760ce38f3c00e852c71fdb66cae849bae8e9ede352719e1581.png";
const GIF: &str = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const GIF_NAME: &str = "ef1955ae757c8b966c83248350331bd3a30f658ced11f387f8ebf05ab3368629.gif";
const PUBLIC_URL: &str = "http://localhost:3001";

fn bytes_of(data_url: &str) -> Vec<u8> {
    profile_images::decode_data_url(data_url).unwrap().0
}

async fn stored(pool: &sqlx::SqlitePool, user_id: &str) -> (Option<String>, Option<String>) {
    sqlx::query_as(r#"SELECT image, banner_css FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_uploaded_avatar_and_header_become_files_served_for_good() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    let res = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": PNG, "bannerCss": GIF }))
        .await;
    res.assert_status_ok();
    let profile: Value = res.json();

    let png = PNG_NAME.to_string();
    let gif = GIF_NAME.to_string();
    // The row keeps paths; clients get them on the public address.
    assert_eq!(
        stored(&pool, &user_id).await,
        (
            Some(format!("/api/profile-images/{png}")),
            Some(format!("/api/profile-images/{gif}"))
        )
    );
    assert_eq!(
        profile["image"],
        format!("{PUBLIC_URL}/api/profile-images/{png}")
    );
    assert_eq!(
        profile["bannerCss"],
        format!("{PUBLIC_URL}/api/profile-images/{gif}")
    );

    // Served without a session, as the image it is, cached for good, never sniffed or run.
    for (name, data_url, content_type) in [(&png, PNG, "image/png"), (&gif, GIF, "image/gif")] {
        let res = server.get(&format!("/api/profile-images/{name}")).await;
        res.assert_status_ok();
        assert_eq!(res.header("content-type"), content_type);
        assert_eq!(
            res.header("cache-control"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(res.header("x-content-type-options"), "nosniff");
        assert!(res
            .header("content-security-policy")
            .to_str()
            .unwrap()
            .contains("sandbox"));
        assert_eq!(res.as_bytes().as_ref(), bytes_of(data_url).as_slice());
    }
}

#[tokio::test]
async fn every_answer_that_shows_a_person_gives_the_url() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, friend_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &user_id, "Flux").await;
    let attachment = common::create_test_attachment(&pool, &user_id, "e.png", "image/png").await;
    server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": PNG, "bannerCss": PNG }))
        .await
        .assert_status_ok();
    let url = format!("{PUBLIC_URL}/api/profile-images/{PNG_NAME}");

    let session: Value = server
        .get("/api/auth/get-session")
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(session["user"]["image"], url);
    assert_eq!(session["user"]["bannerCss"], url);

    let members: Value = server
        .get(&format!("/api/servers/{server_id}/members"))
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(members[0]["image"], url);
    assert_eq!(members[0]["bannerCss"], url);

    let dm: Value = server
        .post("/api/dms")
        .authorization_bearer(&friend_token)
        .json(&json!({ "userId": user_id }))
        .await
        .json();
    assert_eq!(dm["otherUser"]["image"], url);
    let dms: Value = server
        .get("/api/dms")
        .authorization_bearer(&friend_token)
        .await
        .json();
    assert_eq!(dms[0]["otherUser"]["image"], url);

    let emoji: Value = server
        .post(&format!("/api/servers/{server_id}/emojis"))
        .authorization_bearer(&token)
        .json(&json!({ "name": "wave", "attachmentId": attachment }))
        .await
        .json();
    assert_eq!(emoji["uploaderImage"], url);
    let emojis: Value = server
        .get(&format!("/api/servers/{server_id}/emojis"))
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(emojis[0]["uploaderImage"], url);
}

#[tokio::test]
async fn a_profile_update_keeps_its_url_refuses_what_isnt_an_image_and_clears_on_null() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let profile: Value = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": PNG }))
        .await
        .json();
    let before = stored(&pool, &user_id).await;

    // Sending back the URL it was given (on any host, or as a path) changes nothing.
    let url = profile["image"].as_str().unwrap();
    let path = url.strip_prefix(PUBLIC_URL).unwrap();
    for value in [
        url.to_string(),
        path.to_string(),
        format!("https://elsewhere.example{path}"),
    ] {
        server
            .patch("/api/users/me")
            .authorization_bearer(&token)
            .json(&json!({ "image": value }))
            .await
            .assert_status_ok();
        assert_eq!(stored(&pool, &user_id).await, before);
    }

    for (field, value) in [
        ("image", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
        ("image", "https://example.com/me.png"),
        ("bannerCss", "linear-gradient(135deg, #000428, #004e92)"),
        ("image", "/api/profile-images/0000000000000000000000000000000000000000000000000000000000000000.png"),
    ] {
        server
            .patch("/api/users/me")
            .authorization_bearer(&token)
            .json(&json!({ field: value }))
            .await
            .assert_status(StatusCode::BAD_REQUEST);
    }
    assert_eq!(stored(&pool, &user_id).await, before);

    let cleared: Value = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": null }))
        .await
        .json();
    assert!(cleared["image"].is_null());
    assert_eq!(stored(&pool, &user_id).await, (None, None));
}

#[tokio::test]
async fn names_that_arent_stored_images_are_not_found() {
    let (server, _pool) = common::setup().await;
    for name in [
        "0000000000000000000000000000000000000000000000000000000000000000.png",
        "0000000000000000000000000000000000000000000000000000000000000000.svg",
        "..%2F..%2Fflux.db",
        "abc.png",
    ] {
        server
            .get(&format!("/api/profile-images/{name}"))
            .await
            .assert_status(StatusCode::NOT_FOUND);
    }
}

/// Everyone hears of a new avatar as its URL, not its bytes.
#[tokio::test]
async fn the_profile_update_event_carries_the_url() {
    let (base, pool) = start_server().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;
    let mut observer = ws_connect(&base, &observer_token).await;
    drain_messages(&mut observer).await;

    let profile: Value = reqwest::Client::new()
        .patch(format!("{base}/api/users/me"))
        .bearer_auth(&token)
        .json(&json!({ "image": PNG }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let events = drain_messages(&mut observer).await;
    let update = events
        .iter()
        .find(|m| m["type"] == "profile_update")
        .expect("profile_update");
    assert_eq!(update["image"], profile["image"]);
    assert!(update["image"]
        .as_str()
        .unwrap()
        .starts_with(&format!("{PUBLIC_URL}/api/profile-images/")));
}

/// Databases from before keep data URLs in the rows: at startup each becomes a file and its
/// path, once; what isn't an image stays as it was.
#[tokio::test]
async fn startup_moves_inline_pictures_into_files_once() {
    let pool = common::setup_test_db().await;
    let dir = std::env::temp_dir().join(format!("flux-profile-images-{}", uuid::Uuid::new_v4()));
    let upload_dir = dir.to_str().unwrap();
    let (alice, _) = common::create_test_user(&pool, "alice").await;
    let (bob, _) = common::create_test_user(&pool, "bob").await;
    let (carol, _) = common::create_test_user(&pool, "carol").await;
    let broken = "data:image/png;base64,bm90IGFuIGltYWdl";
    for (id, image, banner) in [
        (&alice, Some(PNG), Some(GIF)),
        (&bob, Some(broken), None),
        (&carol, Some("https://example.com/old.png"), None),
    ] {
        sqlx::query(r#"UPDATE "user" SET image = ?, banner_css = ? WHERE id = ?"#)
            .bind(image)
            .bind(banner)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }

    profile_images::migrate(&pool, upload_dir).await.unwrap();

    let png = PNG_NAME.to_string();
    let gif = GIF_NAME.to_string();
    assert_eq!(
        stored(&pool, &alice).await,
        (
            Some(format!("/api/profile-images/{png}")),
            Some(format!("/api/profile-images/{gif}"))
        )
    );
    assert_eq!(
        std::fs::read(dir.join("profile-images").join(&png)).unwrap(),
        bytes_of(PNG)
    );
    assert_eq!(
        std::fs::read(dir.join("profile-images").join(&gif)).unwrap(),
        bytes_of(GIF)
    );
    assert_eq!(stored(&pool, &bob).await, (Some(broken.into()), None));
    assert_eq!(
        stored(&pool, &carol).await.0.as_deref(),
        Some("https://example.com/old.png")
    );

    // Again: nothing left to move, nothing changes.
    let modified = std::fs::metadata(dir.join("profile-images").join(&png))
        .unwrap()
        .modified()
        .unwrap();
    profile_images::migrate(&pool, upload_dir).await.unwrap();
    assert_eq!(
        stored(&pool, &alice).await.0,
        Some(format!("/api/profile-images/{png}"))
    );
    assert_eq!(
        std::fs::metadata(dir.join("profile-images").join(&png))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
