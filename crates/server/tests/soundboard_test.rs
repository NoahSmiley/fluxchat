mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::{json, Value};

/// A server of "owner" with one of their uploads: the owner's id and token, the server's id and
/// the upload's id.
async fn setup(pool: &sqlx::SqlitePool) -> (String, String, String, String) {
    let (owner_id, token) = common::create_test_user(pool, "owner").await;
    let server_id = common::create_test_server(pool, &owner_id, "TestServer").await;
    let audio = common::create_test_attachment(pool, &owner_id, "sound.mp3", "audio/mpeg").await;
    (owner_id, token, server_id, audio)
}

async fn sounds(server: &TestServer, token: &str, server_id: &str) -> Vec<Value> {
    server
        .get(&format!("/api/servers/{server_id}/soundboard"))
        .authorization_bearer(token)
        .await
        .json()
}

#[tokio::test]
async fn admins_add_change_and_remove_sounds() {
    let (server, pool) = common::setup().await;
    let (_, token, server_id, audio) = setup(&pool).await;
    let path = format!("/api/servers/{server_id}/soundboard");

    let res = server
        .post(&path)
        .authorization_bearer(&token)
        .json(&json!({ "name": "Test Sound", "audioAttachmentId": audio, "volume": 0.5 }))
        .await;
    res.assert_status(StatusCode::CREATED);
    let sound: Value = res.json();
    assert_eq!(
        (&sound["name"], &sound["volume"], &sound["serverId"]),
        (&json!("Test Sound"), &json!(0.5), &json!(server_id))
    );
    let sound_path = format!("{path}/{}", sound["id"].as_str().unwrap());

    let updated: Value = server
        .patch(&sound_path)
        .authorization_bearer(&token)
        .json(&json!({ "name": "Updated Name", "volume": 0.8 }))
        .await
        .json();
    assert_eq!(
        (&updated["name"], &updated["volume"]),
        (&json!("Updated Name"), &json!(0.8))
    );

    server
        .delete(&sound_path)
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert!(sounds(&server, &token, &server_id).await.is_empty());
}

#[tokio::test]
async fn a_sound_needs_a_name_and_the_admins_own_upload() {
    let (server, pool) = common::setup().await;
    let (_, token, server_id, audio) = setup(&pool).await;
    let (member_id, member_token) = common::create_test_user(&pool, "member").await;
    common::add_member(&pool, &member_id, &server_id, "member").await;
    let own = common::create_test_attachment(&pool, &member_id, "s.mp3", "audio/mpeg").await;

    let path = format!("/api/servers/{server_id}/soundboard");
    for (token, body, status, error) in [
        (
            &token,
            json!({ "name": "", "audioAttachmentId": audio }),
            400,
            "Name is required",
        ),
        (
            &token,
            json!({ "name": "S", "audioAttachmentId": own }),
            400,
            "Invalid audio attachment",
        ),
        (
            &member_token,
            json!({ "name": "S", "audioAttachmentId": own }),
            403,
            "Insufficient permissions",
        ),
    ] {
        let mut body = body;
        body["volume"] = json!(0.5);
        let res = server
            .post(&path)
            .authorization_bearer(token)
            .json(&body)
            .await;
        res.assert_status(StatusCode::from_u16(status).unwrap());
        assert_eq!(res.json::<Value>()["error"], error);
    }
}

#[tokio::test]
async fn members_favorite_sounds_and_outsiders_see_none() {
    let (server, pool) = common::setup().await;
    let (_, token, server_id, audio) = setup(&pool).await;
    let path = format!("/api/servers/{server_id}/soundboard");
    let sound: Value = server
        .post(&path)
        .authorization_bearer(&token)
        .json(&json!({ "name": "Fav Sound", "audioAttachmentId": audio, "volume": 0.5 }))
        .await
        .json();
    let favorite = format!("{path}/{}/favorite", sound["id"].as_str().unwrap());

    server
        .post(&favorite)
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert_eq!(
        sounds(&server, &token, &server_id).await[0]["favorited"],
        true
    );
    server
        .delete(&favorite)
        .authorization_bearer(&token)
        .await
        .assert_status(StatusCode::NO_CONTENT);
    assert_eq!(
        sounds(&server, &token, &server_id).await[0]["favorited"],
        false
    );

    let (_, outsider) = common::create_test_user(&pool, "outsider").await;
    for request in [server.get(&path), server.post(&favorite)] {
        let res = request.authorization_bearer(&outsider).await;
        res.assert_status(StatusCode::FORBIDDEN);
        assert_eq!(res.json::<Value>()["error"], "Not a member of this server");
    }
}
