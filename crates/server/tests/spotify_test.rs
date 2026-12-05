//! Linking Spotify, and listening sessions with their queue.

mod common;

use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::{json, Value};

#[tokio::test]
async fn an_account_links_and_unlinks() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let info = || async {
        server
            .get("/api/spotify/auth-info")
            .authorization_bearer(&token)
            .await
            .json::<Value>()
    };
    let unlink = || async {
        let body: Value = server
            .post("/api/spotify/unlink")
            .authorization_bearer(&token)
            .await
            .json();
        assert_eq!(body["success"], true);
    };
    assert_eq!(
        info().await,
        json!({ "linked": false, "displayName": null })
    );
    // Unlinking what isn't linked is fine.
    unlink().await;

    let res = server
        .get("/api/spotify/token")
        .authorization_bearer(&token)
        .await;
    res.assert_status(StatusCode::UNAUTHORIZED);
    assert_eq!(res.json::<Value>()["error"], "Spotify not linked");

    let started: Value = server
        .post("/api/spotify/init-auth")
        .authorization_bearer(&token)
        .json(&json!({ "codeVerifier": "test-verifier-string" }))
        .await
        .json();
    assert!(!started["state"].as_str().unwrap().is_empty());
    assert!(!started["redirectUri"].as_str().unwrap().is_empty());

    common::link_spotify_account(&pool, &user_id, "SpotifyUser").await;
    assert_eq!(
        info().await,
        json!({ "linked": true, "displayName": "SpotifyUser" })
    );
    unlink().await;
    assert_eq!(info().await["linked"], false);
}

#[tokio::test]
async fn oauth_callback_escapes_the_reflected_error() {
    let (server, _pool) = common::setup().await;
    let res = server
        .get("/api/spotify/callback")
        .add_query_param("error", "<script>alert(1)</script>")
        .await;
    res.assert_status_ok();
    let page = res.text();
    assert!(!page.contains("<script>alert(1)</script>"), "{page}");
    assert!(
        page.contains("&lt;script&gt;alert(1)&lt;/script&gt;"),
        "{page}"
    );
}

/// A session in the voice channel of alice's server, with her as its host: its id.
async fn session(server: &TestServer, token: &str, channel: &str) -> String {
    let res = server
        .post("/api/spotify/sessions")
        .authorization_bearer(token)
        .json(&json!({ "voiceChannelId": channel }))
        .await;
    res.assert_status_ok();
    res.json::<Value>()["sessionId"]
        .as_str()
        .unwrap()
        .to_string()
}

fn track(name: &str) -> Value {
    json!({
        "trackUri": format!("yt:{name}"),
        "trackName": name,
        "trackArtist": "Artist",
        "trackDurationMs": 1000,
        "source": "youtube"
    })
}

#[tokio::test]
async fn a_session_keeps_one_queue_for_its_channel() {
    let (server, pool) = common::setup().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_server_id, channel) = common::create_server_with_voice_channel(&pool, &user_id).await;
    let current = || async {
        server
            .get(&format!("/api/spotify/sessions/channel/{channel}"))
            .authorization_bearer(&token)
            .await
            .json::<Value>()
    };
    assert_eq!(current().await, json!({ "session": null, "queue": [] }));

    let id = session(&server, &token, &channel).await;
    let again: Value = server
        .post("/api/spotify/sessions")
        .authorization_bearer(&token)
        .json(&json!({ "voiceChannelId": channel }))
        .await
        .json();
    assert_eq!(again, json!({ "sessionId": id, "existing": true }));

    let mut items = Vec::new();
    for name in ["first", "second", "third"] {
        let res = server
            .post(&format!("/api/spotify/sessions/{id}/queue"))
            .authorization_bearer(&token)
            .json(&track(name))
            .await;
        res.assert_status_ok();
        items.push(res.json::<Value>()["id"].as_str().unwrap().to_string());
    }
    let body = current().await;
    assert_eq!(body["session"]["voiceChannelId"], channel.as_str());
    let order: Vec<_> = body["queue"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            (
                item["trackName"].clone(),
                item["position"].clone(),
                item["source"].clone(),
            )
        })
        .collect();
    assert_eq!(
        order,
        [
            (json!("first"), json!(0), json!("youtube")),
            (json!("second"), json!(1), json!("youtube")),
            (json!("third"), json!(2), json!("youtube"))
        ]
    );

    let removed: Value = server
        .delete(&format!("/api/spotify/sessions/{id}/queue/{}", items[1]))
        .authorization_bearer(&token)
        .await
        .json();
    assert_eq!(removed["success"], true);
    assert_eq!(current().await["queue"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn only_the_host_ends_a_session() {
    let (server, pool) = common::setup().await;
    let (alice_id, alice) = common::create_test_user(&pool, "alice").await;
    let (bob_id, bob) = common::create_test_user(&pool, "bob").await;
    let (server_id, channel) = common::create_server_with_voice_channel(&pool, &alice_id).await;
    common::add_member(&pool, &bob_id, &server_id, "member").await;
    let id = session(&server, &alice, &channel).await;
    let end = format!("/api/spotify/sessions/{id}/end");

    let res = server.delete(&end).authorization_bearer(&bob).await;
    res.assert_status(StatusCode::FORBIDDEN);
    assert_eq!(res.json::<Value>()["error"], "Not the host");
    let res = server.delete(&end).authorization_bearer(&alice).await;
    assert_eq!(res.json::<Value>()["success"], true);
}

/// Listening sessions belong to a voice channel; only members of that channel's
/// server may create, read or edit them.
#[tokio::test]
async fn outsiders_cannot_use_a_servers_listening_session() {
    let (server, pool) = common::setup().await;
    let (owner_id, owner) = common::create_test_user(&pool, "alice").await;
    let (_outsider_id, outsider) = common::create_test_user(&pool, "mallory").await;
    let (_server_id, channel) = common::create_server_with_voice_channel(&pool, &owner_id).await;

    let sessions = "/api/spotify/sessions";
    server
        .post(sessions)
        .authorization_bearer(&outsider)
        .json(&json!({ "voiceChannelId": channel }))
        .await
        .assert_status(StatusCode::FORBIDDEN);
    let id = session(&server, &owner, &channel).await;
    let res = server
        .post(&format!("{sessions}/{id}/queue"))
        .authorization_bearer(&owner)
        .json(&track("song"))
        .await;
    let item = res.json::<Value>()["id"].as_str().unwrap().to_string();

    for request in [
        server.get(&format!("{sessions}/channel/{channel}")),
        server
            .post(&format!("{sessions}/{id}/queue"))
            .json(&track("spam")),
        server.delete(&format!("{sessions}/{id}/queue/{item}")),
    ] {
        request
            .authorization_bearer(&outsider)
            .await
            .assert_status(StatusCode::FORBIDDEN);
    }

    // Unknown channels and sessions are 404s.
    let unknown = uuid::Uuid::new_v4().to_string();
    for request in [
        server
            .post(sessions)
            .json(&json!({ "voiceChannelId": unknown })),
        server
            .post(&format!("{sessions}/nope/queue"))
            .json(&track("x")),
        server.delete(&format!("{sessions}/{unknown}/queue/item")),
    ] {
        request
            .authorization_bearer(&owner)
            .await
            .assert_status(StatusCode::NOT_FOUND);
    }
}
