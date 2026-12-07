//! Pins the gateway's JSON wire format, which the web and desktop clients depend on.

use flux_server::models::{Attachment, Channel, DmMessage, Message, QueueItem, VoiceParticipant};
use flux_server::ws::events::{ActivityInfo, ClientEvent, E2eeAdd, PlaybackControl, ServerEvent};
use serde_json::{json, Value};

fn encode(event: ServerEvent) -> Value {
    serde_json::to_value(event).unwrap()
}

fn s(v: &str) -> String {
    v.to_string()
}

fn activity() -> ActivityInfo {
    ActivityInfo {
        name: s("Song"),
        activity_type: s("listening"),
        artist: Some(s("Artist")),
        album_art: None,
        duration_ms: Some(1000),
        progress_ms: None,
    }
}

#[test]
fn server_events() {
    let message = Message {
        id: s("m1"),
        channel_id: s("c1"),
        sender_id: s("u1"),
        content: s("hi"),
        created_at: s("t0"),
        edited_at: None,
        embeds: None,
        suppress_embeds: false,
        pinned_at: None,
        pinned_by: None,
        forward: None,
        poll: None,
    };
    let attachment = Attachment {
        id: s("a1"),
        message_id: Some(s("m1")),
        uploader_id: s("u1"),
        filename: s("f.png"),
        content_type: s("image/png"),
        size: 3,
        created_at: s("t0"),
        width: None,
        height: None,
    };
    assert_eq!(
        encode(ServerEvent::Message {
            message: Box::new(message.clone()),
            attachments: vec![attachment],
            nonce: None,
        }),
        json!({"type": "message", "message": {"id": "m1", "channelId": "c1", "senderId": "u1", "content": "hi", "createdAt": "t0", "editedAt": null},
               "attachments": [{"id": "a1", "messageId": "m1", "uploaderId": "u1", "filename": "f.png", "contentType": "image/png", "size": 3, "createdAt": "t0"}]})
    );
    assert_eq!(
        encode(ServerEvent::Message {
            message: Box::new(message.clone()),
            attachments: vec![],
            nonce: None,
        }),
        json!({"type": "message", "message": {"id": "m1", "channelId": "c1", "senderId": "u1", "content": "hi", "createdAt": "t0", "editedAt": null}})
    );
    // An acknowledged send's event carries its nonce.
    assert_eq!(
        encode(ServerEvent::Message {
            message: Box::new(message),
            attachments: vec![],
            nonce: Some(s("n-1")),
        }),
        json!({"type": "message", "message": {"id": "m1", "channelId": "c1", "senderId": "u1", "content": "hi", "createdAt": "t0", "editedAt": null},
               "nonce": "n-1"})
    );
    assert_eq!(
        encode(ServerEvent::MessageEdit {
            message_id: s("m1"),
            content: s("x"),
            edited_at: s("t1")
        }),
        json!({"type": "message_edit", "messageId": "m1", "content": "x", "editedAt": "t1"})
    );
    assert_eq!(
        encode(ServerEvent::MessageEmbeds {
            message_id: s("m1"),
            channel_id: s("c1"),
            embeds: vec![],
            suppress_embeds: true
        }),
        json!({"type": "message_embeds", "messageId": "m1", "channelId": "c1", "embeds": [], "suppressEmbeds": true})
    );
    assert_eq!(
        encode(ServerEvent::Typing {
            channel_id: s("c1"),
            user_id: s("u1"),
            active: true
        }),
        json!({"type": "typing", "channelId": "c1", "userId": "u1", "active": true})
    );
    assert_eq!(
        encode(ServerEvent::Presence {
            user_id: s("u1"),
            status: s("idle")
        }),
        json!({"type": "presence", "userId": "u1", "status": "idle"})
    );
    assert_eq!(
        encode(ServerEvent::VoiceState {
            channel_id: s("v1"),
            participants: vec![VoiceParticipant {
                user_id: s("u1"),
                username: s("al"),
            }],
        }),
        json!({"type": "voice_state", "channelId": "v1", "participants": [{"userId": "u1", "username": "al"}]})
    );
    assert_eq!(
        encode(ServerEvent::VoiceJoinLeave {
            channel_id: s("v1"),
            user_id: s("u1"),
            username: s("al"),
            action: s("join"),
            sound_url: Some(s("/files/a/b"))
        }),
        json!({"type": "voice_join_leave", "channelId": "v1", "userId": "u1", "username": "al", "action": "join", "soundUrl": "/files/a/b"})
    );
    assert_eq!(
        encode(ServerEvent::VoiceJoinLeave {
            channel_id: s("v1"),
            user_id: s("u1"),
            username: s("al"),
            action: s("leave"),
            sound_url: None
        }),
        json!({"type": "voice_join_leave", "channelId": "v1", "userId": "u1", "username": "al", "action": "leave"})
    );
    assert_eq!(
        encode(ServerEvent::ReactionAdd {
            message_id: s("m1"),
            user_id: s("u1"),
            emoji: s("+1")
        }),
        json!({"type": "reaction_add", "messageId": "m1", "userId": "u1", "emoji": "+1"})
    );
    assert_eq!(
        encode(ServerEvent::ReactionRemove {
            message_id: s("m1"),
            user_id: s("u1"),
            emoji: s("+1")
        }),
        json!({"type": "reaction_remove", "messageId": "m1", "userId": "u1", "emoji": "+1"})
    );
    assert_eq!(
        encode(ServerEvent::MessageDelete {
            message_id: s("m1"),
            channel_id: s("c1")
        }),
        json!({"type": "message_delete", "messageId": "m1", "channelId": "c1"})
    );
    assert_eq!(
        encode(ServerEvent::DmMessage {
            message: DmMessage {
                id: s("d1"),
                dm_channel_id: s("dc"),
                sender_id: s("u1"),
                ciphertext: s("xx"),
                mls_epoch: 3,
                created_at: s("t0"),
                from_old_app: false,
            },
        }),
        json!({"type": "dm_message", "message": {"id": "d1", "dmChannelId": "dc", "senderId": "u1", "ciphertext": "xx", "mlsEpoch": 3, "createdAt": "t0"}})
    );
    assert_eq!(
        encode(ServerEvent::DmMessage {
            message: DmMessage {
                id: s("d2"),
                dm_channel_id: s("dc"),
                sender_id: s("u1"),
                ciphertext: s("xx"),
                mls_epoch: 1,
                created_at: s("t1"),
                from_old_app: true,
            },
        }),
        json!({"type": "dm_message", "message": {"id": "d2", "dmChannelId": "dc", "senderId": "u1", "ciphertext": "xx", "mlsEpoch": 1, "createdAt": "t1", "fromOldApp": true}})
    );
    assert_eq!(
        encode(ServerEvent::MemberJoined {
            server_id: s("s1"),
            user_id: s("u1"),
            username: s("al"),
            image: None,
            role: s("member"),
        }),
        json!({"type": "member_joined", "serverId": "s1", "userId": "u1", "username": "al", "image": null, "role": "member"})
    );
    assert_eq!(
        encode(ServerEvent::ChannelUpdate {
            channel_id: s("c1"),
            name: None,
            bitrate: None
        }),
        json!({"type": "channel_update", "channelId": "c1", "bitrate": null})
    );
    assert_eq!(
        encode(ServerEvent::ProfileUpdate {
            user_id: s("u1"),
            username: Some(s("al")),
            image: Some(None),
        }),
        json!({"type": "profile_update", "userId": "u1", "username": "al", "image": null})
    );
    assert_eq!(
        encode(ServerEvent::ActivityUpdate {
            user_id: s("u1"),
            activity: Some(activity())
        }),
        json!({"type": "activity_update", "userId": "u1", "activity": {"name": "Song", "activityType": "listening", "artist": "Artist", "durationMs": 1000}})
    );
    assert_eq!(
        encode(ServerEvent::ActivityUpdate {
            user_id: s("u1"),
            activity: None
        }),
        json!({"type": "activity_update", "userId": "u1", "activity": null})
    );
    assert_eq!(
        encode(ServerEvent::ServerUpdated {
            server_id: s("s1"),
            name: s("n"),
            thread_cleanup: true
        }),
        json!({"type": "server_updated", "serverId": "s1", "name": "n", "threadCleanup": true})
    );
    assert_eq!(
        encode(ServerEvent::MemberRoleUpdated {
            server_id: s("s1"),
            user_id: s("u1"),
            role: s("admin")
        }),
        json!({"type": "member_role_updated", "serverId": "s1", "userId": "u1", "role": "admin"})
    );
    assert_eq!(
        encode(ServerEvent::MemberLeft {
            server_id: s("s1"),
            user_id: s("u1")
        }),
        json!({"type": "member_left", "serverId": "s1", "userId": "u1"})
    );
    let queue_item = QueueItem {
        id: s("q1"),
        session_id: s("ls"),
        track_uri: s("spotify:track:1"),
        track_name: s("T"),
        track_artist: s("A"),
        track_album: None,
        track_image_url: Some(s("img")),
        track_duration_ms: 9,
        added_by_user_id: s("u1"),
        position: 0,
        created_at: s("t0"),
        source: s("spotify"),
    };
    assert_eq!(
        encode(ServerEvent::SpotifyQueueUpdate {
            session_id: s("ls"),
            voice_channel_id: s("v1"),
            queue_item
        }),
        json!({"type": "spotify_queue_update", "sessionId": "ls", "voiceChannelId": "v1", "queueItem": {
            "id": "q1", "sessionId": "ls", "trackUri": "spotify:track:1", "trackName": "T", "trackArtist": "A", "trackAlbum": null,
            "trackImageUrl": "img", "trackDurationMs": 9, "addedByUserId": "u1", "position": 0, "createdAt": "t0", "source": "spotify"}})
    );
    assert_eq!(
        encode(spotify_playback_sync()),
        json!({
            "type": "spotify_playback_sync", "sessionId": "ls", "voiceChannelId": "v1", "action": "play",
            "trackUri": "spotify:track:1", "source": "youtube", "trackName": "T", "trackDurationMs": 5
        })
    );
    assert_eq!(
        encode(ServerEvent::SpotifyQueueRemove {
            session_id: s("ls"),
            voice_channel_id: s("v1"),
            item_id: s("q1")
        }),
        json!({"type": "spotify_queue_remove", "sessionId": "ls", "voiceChannelId": "v1", "itemId": "q1"})
    );
    assert_eq!(
        encode(ServerEvent::SpotifySessionEnded {
            session_id: s("ls"),
            voice_channel_id: s("v1")
        }),
        json!({"type": "spotify_session_ended", "sessionId": "ls", "voiceChannelId": "v1"})
    );
    assert_eq!(
        encode(ServerEvent::SoundboardPlay {
            channel_id: s("v1"),
            sound_id: s("sb"),
            audio_attachment_id: s("a1"),
            audio_filename: s("x.mp3"),
            volume: 0.5,
            username: s("al"),
        }),
        json!({"type": "soundboard_play", "channelId": "v1", "soundId": "sb", "audioAttachmentId": "a1", "audioFilename": "x.mp3", "volume": 0.5, "username": "al"})
    );
    let channel = Channel {
        id: s("r1"),
        server_id: s("s1"),
        name: s("Room"),
        channel_type: s("voice"),
        bitrate: None,
        parent_id: None,
        position: 2,
        is_room: 1,
        creator_id: Some(s("u1")),
        is_locked: 0,
        created_at: s("t0"),
    };
    assert_eq!(
        encode(ServerEvent::RoomCreated { channel }),
        json!({"type": "room_created", "channel": {"id": "r1", "serverId": "s1", "name": "Room", "type": "voice", "bitrate": null,
               "parentId": null, "position": 2, "isRoom": 1, "creatorId": "u1", "isLocked": 0, "createdAt": "t0"}})
    );
    assert_eq!(
        encode(ServerEvent::RoomDeleted {
            channel_id: s("r1"),
            server_id: s("s1")
        }),
        json!({"type": "room_deleted", "channelId": "r1", "serverId": "s1"})
    );
    assert_eq!(
        encode(ServerEvent::RoomLockToggled {
            channel_id: s("r1"),
            server_id: s("s1"),
            is_locked: true
        }),
        json!({"type": "room_lock_toggled", "channelId": "r1", "serverId": "s1", "isLocked": true})
    );
    assert_eq!(
        encode(ServerEvent::RoomKnock {
            channel_id: s("r1"),
            user_id: s("u1"),
            username: s("al")
        }),
        json!({"type": "room_knock", "channelId": "r1", "userId": "u1", "username": "al"})
    );
    assert_eq!(
        encode(ServerEvent::RoomKnockAccepted {
            channel_id: s("r1")
        }),
        json!({"type": "room_knock_accepted", "channelId": "r1"})
    );
    assert_eq!(
        encode(ServerEvent::RoomInvite {
            channel_id: s("r1"),
            channel_name: s("Room"),
            inviter_username: s("al"),
            server_id: s("s1")
        }),
        json!({"type": "room_invite", "channelId": "r1", "channelName": "Room", "inviterUsername": "al", "serverId": "s1"})
    );
    assert_eq!(
        encode(ServerEvent::RoomForceMove {
            target_channel_id: s("v2"),
            target_channel_name: s("Other")
        }),
        json!({"type": "room_force_move", "targetChannelId": "v2", "targetChannelName": "Other"})
    );
    assert_eq!(
        encode(ServerEvent::ReadState {
            channel_id: s("c1"),
            last_read_at: s("t1"),
            last_read_message_id: s("m1")
        }),
        json!({"type": "read_state", "channelId": "c1", "lastReadAt": "t1", "lastReadMessageId": "m1"})
    );
    assert_eq!(
        encode(ServerEvent::NotificationSettings {
            settings: Default::default()
        }),
        json!({"type": "notification_settings", "settings": {
            "defaultChannelSetting": "only_mentions", "channelSettings": {}, "categorySettings": {},
            "mutedChannels": {}, "mutedCategories": {}, "mutedMentionChannels": {},
            "mutedMentionCategories": {}}})
    );
    assert_eq!(
        encode(ServerEvent::error("nope")),
        json!({"type": "error", "message": "nope"})
    );
    assert_eq!(
        encode(ServerEvent::Error {
            message: s("Message too long"),
            nonce: Some(s("n-1"))
        }),
        json!({"type": "error", "message": "Message too long", "nonce": "n-1"})
    );
    e2ee_server_events();
}

/// docs/E2EE.md, server to client.
fn e2ee_server_events() {
    assert_eq!(
        encode(ServerEvent::E2eeCreate {
            channel_id: s("v1")
        }),
        json!({"type": "e2ee_create", "channelId": "v1"})
    );
    assert_eq!(
        encode(ServerEvent::E2eeProposals {
            channel_id: s("v1"),
            epoch: 3,
            add: vec![E2eeAdd {
                user_id: s("u2"),
                key_package: s("a3A=")
            }],
            remove: vec![s("u3")]
        }),
        json!({"type": "e2ee_proposals", "channelId": "v1", "epoch": 3, "add": [{"userId": "u2", "keyPackage": "a3A="}], "remove": ["u3"]})
    );
    assert_eq!(
        encode(ServerEvent::E2eeCommit {
            channel_id: s("v1"),
            epoch: 4,
            commit: s("Yw==")
        }),
        json!({"type": "e2ee_commit", "channelId": "v1", "epoch": 4, "commit": "Yw=="})
    );
    assert_eq!(
        encode(ServerEvent::E2eeWelcome {
            channel_id: s("v1"),
            epoch: 4,
            welcome: s("dw==")
        }),
        json!({"type": "e2ee_welcome", "channelId": "v1", "epoch": 4, "welcome": "dw=="})
    );
    assert_eq!(
        encode(ServerEvent::E2eeExecute {
            channel_id: s("v1"),
            epoch: 4
        }),
        json!({"type": "e2ee_execute", "channelId": "v1", "epoch": 4})
    );
}

fn spotify_playback_sync() -> ServerEvent {
    ServerEvent::SpotifyPlaybackSync {
        voice_channel_id: s("v1"),
        playback: PlaybackControl {
            session_id: s("ls"),
            action: s("play"),
            track_uri: Some(s("spotify:track:1")),
            position_ms: None,
            source: s("youtube"),
            track_name: Some(s("T")),
            track_artist: None,
            track_image_url: None,
            track_duration_ms: Some(5),
        },
    }
}

fn decode(value: Value) -> ClientEvent {
    serde_json::from_value(value).unwrap()
}

#[test]
fn client_events() {
    assert!(matches!(
        decode(json!({"type": "send_message", "channelId": "c1", "content": "x"})),
        ClientEvent::SendMessage { channel_id, content, attachment_ids, poll: None, nonce: None } if channel_id == "c1" && content == "x" && attachment_ids.is_empty()
    ));
    assert!(matches!(
        decode(json!({"type": "send_message", "channelId": "c1", "content": "x", "attachmentIds": ["a", "b"]})),
        ClientEvent::SendMessage { attachment_ids, .. } if attachment_ids == ["a", "b"]
    ));
    assert!(matches!(
        decode(json!({"type": "send_message", "channelId": "c1", "content": "x", "nonce": "Ab_9-z"})),
        ClientEvent::SendMessage { nonce: Some(n), .. } if n == "Ab_9-z"
    ));
    // A nonce that isn't 1 to 64 of [A-Za-z0-9_-] is ignored, and the send goes as if it had none.
    for nonce in [json!(""), json!("a b"), json!("x".repeat(65)), json!(7), json!(null), json!({})] {
        assert!(matches!(
            decode(json!({"type": "send_message", "channelId": "c1", "content": "x", "nonce": nonce})),
            ClientEvent::SendMessage { nonce: None, .. }
        ));
    }
    assert!(matches!(
        decode(json!({"type": "edit_message", "messageId": "m1", "content": "y"})),
        ClientEvent::EditMessage { message_id, content } if message_id == "m1" && content == "y"
    ));
    assert!(
        matches!(decode(json!({"type": "typing_start", "channelId": "c1"})), ClientEvent::TypingStart { channel_id } if channel_id == "c1")
    );
    assert!(
        matches!(decode(json!({"type": "typing_stop", "channelId": "c1"})), ClientEvent::TypingStop { channel_id } if channel_id == "c1")
    );
    assert!(
        matches!(decode(json!({"type": "join_channel", "channelId": "c1"})), ClientEvent::JoinChannel { channel_id } if channel_id == "c1")
    );
    assert!(
        matches!(decode(json!({"type": "leave_channel", "channelId": "c1"})), ClientEvent::LeaveChannel { channel_id } if channel_id == "c1")
    );
    assert!(matches!(
        decode(json!({"type": "voice_state_update", "channelId": "v1", "action": "join", "e2ee": 1})),
        ClientEvent::VoiceStateUpdate { channel_id, action, e2ee: 1, resume: false } if channel_id == "v1" && action == "join"
    ));
    assert!(matches!(
        decode(json!({"type": "voice_state_update", "channelId": "v1", "action": "join", "e2ee": 1, "resume": true})),
        ClientEvent::VoiceStateUpdate { resume: true, .. }
    ));
    assert!(matches!(
        decode(json!({"type": "voice_state_update", "channelId": "v1", "action": "leave"})),
        ClientEvent::VoiceStateUpdate { action, e2ee: 0, .. } if action == "leave"
    ));
    assert!(matches!(
        decode(json!({"type": "add_reaction", "messageId": "m1", "emoji": "+1"})),
        ClientEvent::AddReaction { message_id, emoji } if message_id == "m1" && emoji == "+1"
    ));
    assert!(matches!(
        decode(json!({"type": "remove_reaction", "messageId": "m1", "emoji": "+1"})),
        ClientEvent::RemoveReaction { message_id, emoji } if message_id == "m1" && emoji == "+1"
    ));
    assert!(matches!(
        decode(json!({"type": "send_dm", "dmChannelId": "d1", "ciphertext": "xx", "mlsEpoch": 2})),
        ClientEvent::SendDm { dm_channel_id, ciphertext, mls_epoch, id } if dm_channel_id == "d1" && ciphertext == "xx" && mls_epoch == 2 && id.is_none()
    ));
    assert!(matches!(
        decode(json!({"type": "send_dm", "dmChannelId": "d1", "ciphertext": "xx", "mlsEpoch": 1, "id": "m1"})),
        ClientEvent::SendDm { id, .. } if id.as_deref() == Some("m1")
    ));
    assert!(
        matches!(decode(json!({"type": "delete_message", "messageId": "m1"})), ClientEvent::DeleteMessage { message_id } if message_id == "m1")
    );
    assert!(
        matches!(decode(json!({"type": "suppress_embeds", "messageId": "m1"})), ClientEvent::SuppressEmbeds { message_id } if message_id == "m1")
    );
    assert!(
        matches!(decode(json!({"type": "join_dm", "dmChannelId": "d1"})), ClientEvent::JoinDm { dm_channel_id } if dm_channel_id == "d1")
    );
    assert!(
        matches!(decode(json!({"type": "leave_dm", "dmChannelId": "d1"})), ClientEvent::LeaveDm { dm_channel_id } if dm_channel_id == "d1")
    );
    assert!(matches!(
        decode(json!({"type": "update_activity", "activity": {"name": "Song", "activityType": "listening", "albumArt": "x", "progressMs": 3}})),
        ClientEvent::UpdateActivity { activity: Some(a) } if a.name == "Song" && a.activity_type == "listening" && a.album_art.as_deref() == Some("x") && a.progress_ms == Some(3)
    ));
    assert!(matches!(
        decode(json!({"type": "update_activity", "activity": null})),
        ClientEvent::UpdateActivity { activity: None }
    ));
    assert!(
        matches!(decode(json!({"type": "update_status", "status": "dnd"})), ClientEvent::UpdateStatus { status } if status == "dnd")
    );
    assert!(matches!(
        decode(json!({"type": "play_sound", "channelId": "v1", "soundId": "sb"})),
        ClientEvent::PlaySound { channel_id, sound_id } if channel_id == "v1" && sound_id == "sb"
    ));
    assert!(
        matches!(decode(json!({"type": "room_knock", "channelId": "r1"})), ClientEvent::RoomKnock { channel_id } if channel_id == "r1")
    );
    assert!(matches!(
        decode(json!({"type": "ack", "channelId": "c1", "messageId": "m1"})),
        ClientEvent::Ack { channel_id, message_id } if channel_id == "c1" && message_id == "m1"
    ));
    assert!(matches!(decode(json!({"type": "ping"})), ClientEvent::Ping));
    spotify_playback_control();
    e2ee_client_events();
}

/// docs/E2EE.md, client to server.
fn e2ee_client_events() {
    assert!(matches!(
        decode(json!({"type": "e2ee_key_package", "channelId": "v1", "keyPackage": "a3A="})),
        ClientEvent::E2eeKeyPackage { channel_id, key_package } if channel_id == "v1" && key_package == "a3A="
    ));
    assert!(matches!(
        decode(json!({"type": "e2ee_commit", "channelId": "v1", "epoch": 2, "commit": "Yw==", "welcome": "dw=="})),
        ClientEvent::E2eeCommit { channel_id, epoch: 2, commit, welcome: Some(w) } if channel_id == "v1" && commit == "Yw==" && w == "dw=="
    ));
    assert!(matches!(
        decode(json!({"type": "e2ee_commit", "channelId": "v1", "epoch": 2, "commit": "Yw=="})),
        ClientEvent::E2eeCommit { welcome: None, .. }
    ));
    assert!(matches!(
        decode(json!({"type": "e2ee_ready", "channelId": "v1", "epoch": 3})),
        ClientEvent::E2eeReady { channel_id, epoch: 3 } if channel_id == "v1"
    ));
    assert!(matches!(
        decode(json!({"type": "e2ee_reset", "channelId": "v1", "keyPackage": "a3A="})),
        ClientEvent::E2eeReset { channel_id, key_package } if channel_id == "v1" && key_package == "a3A="
    ));
}

fn spotify_playback_control() {
    match decode(
        json!({"type": "spotify_playback_control", "sessionId": "ls", "action": "seek", "positionMs": 7}),
    ) {
        ClientEvent::SpotifyPlaybackControl(PlaybackControl {
            session_id,
            action,
            track_uri,
            position_ms,
            source,
            track_name,
            ..
        }) => {
            assert_eq!(
                (session_id.as_str(), action.as_str(), source.as_str()),
                ("ls", "seek", "spotify")
            );
            assert_eq!((track_uri, position_ms, track_name), (None, Some(7), None));
        }
        other => panic!("unexpected {other:?}"),
    }
    match decode(
        json!({"type": "spotify_playback_control", "sessionId": "ls", "action": "skip", "trackUri": "yt:1",
                        "source": "youtube", "trackName": "T", "trackArtist": "A", "trackImageUrl": "i", "trackDurationMs": 5}),
    ) {
        ClientEvent::SpotifyPlaybackControl(PlaybackControl {
            track_uri,
            source,
            track_artist,
            track_image_url,
            track_duration_ms,
            ..
        }) => {
            assert_eq!(track_uri.as_deref(), Some("yt:1"));
            assert_eq!(source, "youtube");
            assert_eq!(
                (
                    track_artist.as_deref(),
                    track_image_url.as_deref(),
                    track_duration_ms
                ),
                (Some("A"), Some("i"), Some(5))
            );
        }
        other => panic!("unexpected {other:?}"),
    }
}
