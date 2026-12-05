//! The gateway's state, driven directly: who gets an event, and what a connection leaves behind.

use flux_server::ws::events::{ActivityInfo, ServerEvent};
use flux_server::ws::gateway::{
    ClientId, GatewayState, Outbox, OutboxReceiver, DEFAULT_OUTBOX_LIMIT,
};

/// A connection of `user_id`, signed in as `name`.
async fn connect(gw: &GatewayState, user_id: &str, name: &str) -> (ClientId, OutboxReceiver) {
    let (tx, rx) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
    let id = gw.next_client_id();
    gw.register(id, user_id.into(), name.into(), tx, "online".into())
        .await;
    (id, rx)
}

/// Knocks, invites and a user's own status go to that user's connections alone; errors and the
/// state on connecting to the one connection.
#[tokio::test]
async fn events_for_one_user_or_connection_reach_only_them() {
    let gw = GatewayState::default();
    let (alice_id, mut alice) = connect(&gw, "u1", "alice").await;
    let (_, mut bob) = connect(&gw, "u2", "bob").await;
    let event = ServerEvent::Error {
        message: "hello".into(),
    };
    gw.send_to_user("u2", &event).await;
    assert!(alice.try_recv().is_err());
    assert!(bob.try_recv().is_ok());
    gw.send_to(alice_id, &event).await;
    assert!(alice.try_recv().is_ok());
    assert!(bob.try_recv().is_err());
}

#[tokio::test]
async fn leaving_voice_gives_the_exit_sound() {
    let gw = GatewayState::default();
    let (cid, _rx) = connect(&gw, "u1", "alice").await;
    gw.voice_join(cid, "vc1", Some("/files/a/bye.mp3".into()))
        .await;
    let left = gw.voice_leave(cid).await.unwrap();
    assert_eq!(left.channel_id, "vc1");
    assert_eq!(left.exit_sound_url.as_deref(), Some("/files/a/bye.mp3"));
    assert!(gw.voice_channel_participants("vc1").await.is_empty());
    assert!(gw.voice_leave(cid).await.is_none());
}

#[tokio::test]
async fn rename_reaches_the_call_and_later_joins() {
    let gw = GatewayState::default();
    let (in_call, _rx1) = connect(&gw, "u1", "NoahSmiley").await;
    let (other_window, _rx2) = connect(&gw, "u1", "NoahSmiley").await;
    gw.voice_join(in_call, "vc1", None).await;

    gw.rename_user("u1", "Noah").await;
    assert_eq!(
        gw.voice_channel_participants("vc1").await[0].username,
        "Noah"
    );

    // The user's other connection joining later carries the new name too.
    gw.voice_join(other_window, "vc2", None).await;
    assert_eq!(
        gw.voice_channel_participants("vc2").await[0].username,
        "Noah"
    );
}

/// What a new connection is told: one activity per user that has one.
#[tokio::test]
async fn activities_are_those_users_have() {
    let gw = GatewayState::default();
    let (cid1, _rx1) = connect(&gw, "u1", "alice").await;
    connect(&gw, "u2", "bob").await;
    let activity = ActivityInfo {
        name: "Spotify".into(),
        activity_type: "listening".into(),
        artist: Some("Artist".into()),
        album_art: None,
        duration_ms: Some(300000),
        progress_ms: Some(60000),
    };
    gw.set_activity(cid1, Some(activity)).await;

    let activities = gw.activities().await;
    assert_eq!(activities.len(), 1);
    assert_eq!(activities[0].0, "u1");
    assert_eq!(activities[0].1.name, "Spotify");
}

#[tokio::test]
async fn unregister_cleans_voice_and_subscriptions() {
    let gw = GatewayState::default();
    let (cid, _rx) = connect(&gw, "u1", "alice").await;
    gw.subscribe_channel(cid, "ch1").await;
    gw.subscribe_dm(cid, "dm1").await;
    gw.voice_join(cid, "vc1", None).await;

    gw.unregister(cid).await;

    assert!(gw.channel_subs.read().await.get("ch1").is_none());
    assert!(gw.dm_subs.read().await.get("dm1").is_none());
    assert!(gw.voice_channel_participants("vc1").await.is_empty());
    assert!(gw.clients.read().await.is_empty());
}
