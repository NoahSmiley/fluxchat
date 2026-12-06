mod common;

use axum::http::StatusCode;
use serde_json::{json, Value};

#[tokio::test]
async fn an_update_answers_with_the_whole_profile() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;

    server
        .patch("/api/users/me")
        .json(&json!({ "username": "nobody" }))
        .await
        .assert_status(StatusCode::UNAUTHORIZED);

    let res = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "image": null }))
        .await;
    res.assert_status_ok();
    let body: Value = res.json();
    assert!(body["image"].is_null());
    assert_eq!(body["id"], user_id);
    assert_eq!(body["username"], "alice");
    assert_eq!(body["email"], "alice@test.com");
    assert_eq!(body["status"], "online");

    let body: Value = server
        .patch("/api/users/me")
        .authorization_bearer(&token)
        .json(&json!({ "username": "newname" }))
        .await
        .json();
    assert_eq!(body["username"], "newname");
}

/// A bad field refuses the whole update.
#[tokio::test]
async fn bad_updates_are_refused_and_change_nothing() {
    let (server, pool) = common::setup().await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    common::create_test_user(&pool, "bob").await;

    for (body, status, error) in [
        (
            json!({ "username": "a" }),
            400,
            "Username must be 2-32 characters",
        ),
        (
            json!({ "username": "bad name!" }),
            400,
            "Username can only contain letters, numbers, hyphens, and underscores",
        ),
        (json!({ "username": "bob" }), 409, "Username already taken"),
        (json!({}), 400, "No fields to update"),
        (
            json!({ "username": "renamed", "introSoundAttachmentId": "not-mine" }),
            400,
            "Invalid attachment",
        ),
    ] {
        let res = server
            .patch("/api/users/me")
            .authorization_bearer(&token)
            .json(&body)
            .await;
        res.assert_status(StatusCode::from_u16(status).unwrap());
        assert_eq!(res.json::<Value>()["error"], error, "{body}");
    }

    let session: Value = server
        .get("/api/auth/get-session")
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(session["user"]["username"], "alice");
}

#[tokio::test]
async fn update_sound_fields() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (other_id, _) = common::create_test_user(&pool, "bob").await;
    let mine = common::create_test_attachment(&pool, &user_id, "hi.mp3", "audio/mpeg").await;
    let theirs = common::create_test_attachment(&pool, &other_id, "yo.mp3", "audio/mpeg").await;
    let update = |body: Value| {
        server
            .patch("/api/users/me")
            .authorization_bearer(&token)
            .json(&body)
    };

    let body: Value = update(json!({ "introSoundAttachmentId": mine }))
        .await
        .json();
    assert_eq!(body["introSoundUrl"], format!("/files/{mine}/hi.mp3"));
    assert!(body["exitSoundUrl"].is_null());

    let res = update(json!({ "exitSoundAttachmentId": theirs })).await;
    res.assert_status(StatusCode::BAD_REQUEST);
    assert_eq!(res.json::<Value>()["error"], "Invalid attachment");

    let body: Value = update(json!({ "introSoundAttachmentId": null }))
        .await
        .json();
    assert!(body["introSoundUrl"].is_null());
}
