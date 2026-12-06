//! Presence with several connections per user (two devices, or the app and its pop-out window).

mod common;

use common::ws_helpers::{drain_messages, send_json, start_server, ws_connect, WsStream};
use serde_json::{json, Value};

/// Closes the connection and gives the server a moment to see it go.
async fn close(mut ws: WsStream) {
    let _ = ws.close(None).await;
    drop(ws);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
}

fn presence_of<'a>(events: &'a [Value], user_id: &str) -> Vec<&'a str> {
    events
        .iter()
        .filter(|m| m["type"] == "presence" && m["userId"] == user_id)
        .filter_map(|m| m["status"].as_str())
        .collect()
}

#[tokio::test]
async fn a_user_goes_offline_only_when_their_last_connection_closes() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;

    let mut observer = ws_connect(&base, &observer_token).await;
    let desktop = ws_connect(&base, &token).await;
    let mut popout = ws_connect(&base, &token).await;
    drain_messages(&mut observer).await;
    drain_messages(&mut popout).await;

    close(desktop).await;
    assert_eq!(
        presence_of(&drain_messages(&mut observer).await, &user_id),
        Vec::<&str>::new(),
        "still connected through the pop-out"
    );

    close(popout).await;
    assert_eq!(
        presence_of(&drain_messages(&mut observer).await, &user_id),
        ["offline"]
    );
}

/// A status set on one connection holds for the user's others: after the one that set it
/// closes, someone connecting is told the status, not the one the other connection began with.
#[tokio::test]
async fn a_status_holds_for_all_of_a_users_connections() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;

    for (status, seen) in [("dnd", vec!["dnd"]), ("invisible", vec![])] {
        let mut setter = ws_connect(&base, &token).await;
        let mut other = ws_connect(&base, &token).await;
        drain_messages(&mut setter).await;
        drain_messages(&mut other).await;
        send_json(
            &mut setter,
            &json!({"type": "update_status", "status": status}),
        )
        .await;
        // The user's other window learns the real status too, invisible included.
        assert_eq!(
            presence_of(&drain_messages(&mut other).await, &user_id).last(),
            Some(&status)
        );
        close(setter).await;

        let mut observer = ws_connect(&base, &observer_token).await;
        assert_eq!(
            presence_of(&drain_messages(&mut observer).await, &user_id),
            seen,
            "{status}"
        );
        close(observer).await;
        close(other).await;
    }
}

#[tokio::test]
async fn closing_one_connection_keeps_the_activity_another_shows() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;

    let mut observer = ws_connect(&base, &observer_token).await;
    let mut playing = ws_connect(&base, &token).await;
    let idle = ws_connect(&base, &token).await;
    send_json(
        &mut playing,
        &json!({"type": "update_activity", "activity": {"name": "Factorio", "activityType": "playing"}}),
    )
    .await;
    drain_messages(&mut observer).await;
    drain_messages(&mut playing).await;

    close(idle).await;
    let events = drain_messages(&mut observer).await;
    assert!(
        !events
            .iter()
            .any(|m| m["type"] == "activity_update" && m["userId"] == user_id),
        "the activity another connection shows stays: {events:?}"
    );

    // The connection with the activity goes: it clears, and so does the user's presence.
    close(playing).await;
    let events = drain_messages(&mut observer).await;
    assert!(events.iter().any(|m| m["type"] == "activity_update"
        && m["userId"] == user_id
        && m["activity"].is_null()));
    assert_eq!(presence_of(&events, &user_id), ["offline"]);
}

#[tokio::test]
async fn an_activity_passes_to_the_connection_that_stays() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;

    let mut observer = ws_connect(&base, &observer_token).await;
    let mut game = ws_connect(&base, &token).await;
    let mut music = ws_connect(&base, &token).await;
    for (ws, name) in [(&mut game, "Factorio"), (&mut music, "Spotify")] {
        send_json(
            ws,
            &json!({"type": "update_activity", "activity": {"name": name, "activityType": "playing"}}),
        )
        .await;
    }
    drain_messages(&mut observer).await;
    drain_messages(&mut music).await;

    close(game).await;
    let events = drain_messages(&mut observer).await;
    let shown: Vec<&Value> = events
        .iter()
        .filter(|m| m["type"] == "activity_update" && m["userId"] == user_id)
        .map(|m| &m["activity"])
        .collect();
    assert_eq!(shown.len(), 1, "{events:?}");
    assert_eq!(shown[0]["name"], "Spotify");
    assert!(presence_of(&events, &user_id).is_empty());
}

/// An invisible user stays unseen when they connect, though they see their own status.
#[tokio::test]
async fn an_invisible_user_connects_unseen() {
    let (base, pool) = start_server().await;
    let (user_id, token) = common::create_test_user(&pool, "alice").await;
    let (_, observer_token) = common::create_test_user(&pool, "bob").await;
    sqlx::query(r#"UPDATE "user" SET status = 'invisible' WHERE id = ?"#)
        .bind(&user_id)
        .execute(&pool)
        .await
        .unwrap();
    let mut observer = ws_connect(&base, &observer_token).await;
    drain_messages(&mut observer).await;

    let mut alice = ws_connect(&base, &token).await;
    assert!(presence_of(&drain_messages(&mut observer).await, &user_id).is_empty());
    assert_eq!(
        presence_of(&drain_messages(&mut alice).await, &user_id),
        ["invisible"]
    );
}
