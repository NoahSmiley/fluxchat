use std::sync::Arc;
use std::time::Duration;

use super::Connection;
use crate::auth::AuthUser;
use crate::membership;
use crate::models::{Channel, SOUND_URL_COLUMNS, SOUND_URL_JOINS};
use crate::ws::events::ServerEvent;
use crate::ws::gateway::LeftVoice;
use crate::AppState;

/// `action` is `join` or `leave`; anything else is ignored. A join must
/// declare the call protocol (`e2ee`): every call is end-to-end encrypted.
/// `resume` on a join takes over the user's own seat with its MLS leaf (S10).
pub(super) async fn voice_state(
    state: &AppState,
    conn: &Connection,
    channel_id: &str,
    action: &str,
    e2ee: u32,
    resume: bool,
) -> sqlx::Result<()> {
    match action {
        "join" if e2ee != crate::e2ee::PROTOCOL => {
            let refused =
                ServerEvent::error("Calls are end-to-end encrypted. Update Flux to join.");
            state.gateway.send_to(conn.id, &refused).await;
        }
        "join" => join(state, conn, channel_id, resume).await?,
        "leave" => {
            let gateway = &state.gateway;
            if let Some(left) = gateway.voice_leave(conn.id).await {
                announce_leave(state, &conn.user, left).await;
            } else if let Some(dropped) = gateway.held_seat(channel_id, &conn.user.id).await {
                // Leaving from another connection while the seat waits after a drop: at once.
                if let Some(left) = gateway
                    .release_hold(channel_id, &conn.user.id, dropped)
                    .await
                {
                    announce_leave(state, &conn.user, left).await;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

/// A connection in a call dropped (S10): its seat waits `config.voice_grace` for the user to come
/// back, with no change anyone sees, then they leave as they would have at once.
pub(super) fn hold_after_drop(state: &Arc<AppState>, conn: &Connection, channel_id: String) {
    let state = Arc::clone(state);
    let (user, dropped) = (conn.user.clone(), conn.id);
    tokio::spawn(async move {
        tokio::time::sleep(state.config.voice_grace).await;
        if let Some(left) = state
            .gateway
            .release_hold(&channel_id, &user.id, dropped)
            .await
        {
            announce_leave(&state, &user, left).await;
        }
    });
}

/// Takes `user_id` out of the call in `channel_id` now, as an admin's move
/// does, with everything a leave brings, even while their seat waits after a drop.
pub async fn remove_from_voice(state: &AppState, channel_id: &str, user_id: &str) {
    let Some((_, username)) = state.gateway.voice_connection(channel_id, user_id).await else {
        return;
    };
    let Some(left) = state.gateway.take_out_of_voice(channel_id, user_id).await else {
        return;
    };
    let user = AuthUser {
        id: user_id.to_string(),
        username,
    };
    announce_leave(state, &user, left).await;
}

/// Puts the connection in a voice channel of a server its user belongs to,
/// if the room rules let them in.
async fn join(
    state: &AppState,
    conn: &Connection,
    channel_id: &str,
    resume: bool,
) -> sqlx::Result<()> {
    let channel: Option<Channel> = sqlx::query_as("SELECT * FROM channels WHERE id = ?")
        .bind(channel_id)
        .fetch_optional(&state.db)
        .await?;
    let Some(channel) = channel.filter(|c| c.channel_type == "voice") else {
        return Ok(());
    };
    if membership::role(&state.db, &conn.user.id, &channel.server_id)
        .await?
        .is_none()
    {
        return Ok(());
    }
    if !crate::rooms::may_enter(state, &channel, &conn.user.id).await? {
        let refused = ServerEvent::error("This room is locked. Knock to get in.");
        state.gateway.send_to(conn.id, &refused).await;
        return Ok(());
    }
    state.gateway.cancel_room_cleanup(channel_id).await;

    let (intro_sound_url, exit_sound_url) = sound_urls(state, &conn.user.id).await;
    let Some(joined) = state
        .gateway
        .join_voice(conn.id, channel_id, exit_sound_url, resume)
        .await
    else {
        return Ok(());
    };
    // Back in the call: a removal for an earlier leave of it leaves them alone from here on.
    state.voice_access.joined(channel_id, &conn.user.id);
    // A server mute or deafen holds in every call until a moderator lifts it.
    let moderation = crate::voice_moderation::of(&state.db, &conn.user.id, &channel.server_id).await?;
    state
        .gateway
        .set_voice_moderation(channel_id, &conn.user.id, moderation)
        .await;
    // Moving from another channel is a full leave of that one.
    for left in joined.left {
        announce_leave(state, &conn.user, left).await;
    }
    // Back in your own seat after a drop: as far as anyone else can tell, you never left.
    if !joined.announce {
        return Ok(());
    }

    let participants = state.gateway.voice_channel_participants(channel_id).await;
    let voice_state = ServerEvent::VoiceState {
        channel_id: channel_id.to_string(),
        participants,
    };
    state.gateway.broadcast_all(&voice_state).await;
    let joined = ServerEvent::VoiceJoinLeave {
        channel_id: channel_id.to_string(),
        user_id: conn.user.id.clone(),
        username: conn.user.username.clone(),
        action: "join".to_string(),
        sound_url: intro_sound_url,
    };
    state.gateway.broadcast_all(&joined).await;

    // The room's music, so whoever joins starts it where everyone else is.
    let room = state.music.rooms.get(channel_id).await;
    let music = ServerEvent::MusicState {
        channel_id: channel_id.to_string(),
        state: Box::new(crate::music::room_view(state, channel_id, &room).await),
    };
    state.gateway.send_to(conn.id, &music).await;
    Ok(())
}

/// The user's join and leave sound URLs. Voice works without them, so a
/// failed lookup only loses the sounds.
async fn sound_urls(state: &AppState, user_id: &str) -> (Option<String>, Option<String>) {
    let urls = sqlx::query_as(&format!(
        r#"SELECT {SOUND_URL_COLUMNS} FROM "user" u {SOUND_URL_JOINS} WHERE u.id = ?"#
    ))
    .bind(user_id)
    .fetch_optional(&state.db)
    .await;
    match urls {
        Ok(urls) => urls.unwrap_or_default(),
        Err(e) => {
            tracing::error!("Loading voice sounds of {user_id}: {e}");
            (None, None)
        }
    }
}

/// Tells everyone a user left a voice channel. A room they ran passes on; an
/// empty channel pauses its music and, if it is a room, is scheduled for
/// deletion. Their identities are removed from the call's LiveKit rooms
/// (crate::voice_access), unless they are back by then.
pub(super) async fn announce_leave(state: &AppState, user: &AuthUser, left: LeftVoice) {
    crate::voice_access::left_call(
        &state.voice_servers,
        &state.gateway,
        &state.voice_access,
        &left.channel_id,
        &user.id,
    );
    let participants = state
        .gateway
        .voice_channel_participants(&left.channel_id)
        .await;
    if !participants.is_empty() {
        if let Err(e) = crate::rooms::hand_over(state, &left.channel_id, &user.id).await {
            tracing::error!("Handing over room {}: {e}", left.channel_id);
        }
    } else {
        crate::music::pause_empty(state, &left.channel_id).await;
        let is_room: sqlx::Result<Option<bool>> =
            sqlx::query_scalar("SELECT is_room = 1 FROM channels WHERE id = ?")
                .bind(&left.channel_id)
                .fetch_optional(&state.db)
                .await;
        match is_room {
            Ok(Some(true)) => {
                let delay = Duration::from_secs(state.config.room_cleanup_delay_secs);
                state
                    .gateway
                    .schedule_room_cleanup(left.channel_id.clone(), delay, state.db.clone())
                    .await;
            }
            Ok(_) => {}
            Err(e) => tracing::error!("Checking whether {} is a room: {e}", left.channel_id),
        }
    }

    let event = ServerEvent::VoiceJoinLeave {
        channel_id: left.channel_id.clone(),
        user_id: user.id.clone(),
        username: user.username.clone(),
        action: "leave".to_string(),
        sound_url: left.exit_sound_url,
    };
    state.gateway.broadcast_all(&event).await;
    let voice_state = ServerEvent::VoiceState {
        channel_id: left.channel_id,
        participants,
    };
    state.gateway.broadcast_all(&voice_state).await;
}

/// Plays a soundboard sound for everyone. The sender must be in that voice channel.
pub(super) async fn play_sound(
    state: &AppState,
    conn: &Connection,
    channel_id: String,
    sound_id: String,
) -> sqlx::Result<()> {
    if state.gateway.voice_channel_of(conn.id).await.as_deref() != Some(channel_id.as_str()) {
        return Ok(());
    }
    let sound: Option<(String, String, f64)> = sqlx::query_as(
        "SELECT s.audio_attachment_id, a.filename, s.volume
         FROM soundboard_sounds s
         JOIN attachments a ON a.id = s.audio_attachment_id
         WHERE s.id = ?",
    )
    .bind(&sound_id)
    .fetch_optional(&state.db)
    .await?;
    let Some((audio_attachment_id, audio_filename, volume)) = sound else {
        return Ok(());
    };

    let event = ServerEvent::SoundboardPlay {
        channel_id,
        sound_id,
        audio_attachment_id,
        audio_filename,
        volume,
        username: conn.user.username.clone(),
    };
    state.gateway.broadcast_all(&event).await;
    Ok(())
}

/// Asks to enter a locked room: notifies its creator and the server's admins. Only members of
/// the server knock.
pub(super) async fn room_knock(
    state: &AppState,
    conn: &Connection,
    channel_id: String,
) -> sqlx::Result<()> {
    let room: Option<(Option<String>, bool, String)> =
        sqlx::query_as("SELECT creator_id, is_locked != 0, server_id FROM channels WHERE id = ?")
            .bind(&channel_id)
            .fetch_optional(&state.db)
            .await?;
    let Some((creator_id, true, server_id)) = room else {
        return Ok(());
    };
    if membership::role(&state.db, &conn.user.id, &server_id)
        .await?
        .is_none()
    {
        return Ok(());
    }

    let event = ServerEvent::RoomKnock {
        channel_id,
        user_id: conn.user.id.clone(),
        username: conn.user.username.clone(),
    };
    if let Some(creator_id) = &creator_id {
        state.gateway.send_to_user(creator_id, &event).await;
    }

    let admins: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM memberships WHERE server_id = ? AND role IN ('admin', 'owner')",
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    for admin_id in admins {
        if Some(&admin_id) != creator_id.as_ref() && admin_id != conn.user.id {
            state.gateway.send_to_user(&admin_id, &event).await;
        }
    }
    Ok(())
}
