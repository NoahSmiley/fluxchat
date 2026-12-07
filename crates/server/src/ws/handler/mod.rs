mod chat;
mod dm;
mod forward;
mod pins;
mod polls;
mod presence;
mod spotify;
mod voice;

use axum::{
    extract::{
        ws::{Message, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use futures::{stream::SplitSink, SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::Arc;

use crate::auth::{self, AuthUser};
use crate::ws::events::ClientEvent;
use crate::ws::gateway::{ClientId, Outbox, OutboxReceiver};
use crate::AppState;

pub use voice::remove_from_voice;

/// How much of a client's socket is read at a time, allocated up front for every
/// connection. Client events are small (hundreds of bytes, a few KB for call
/// keys) and larger ones are read in more steps; tungstenite's default is 128 KB.
const READ_BUFFER: usize = 16 * 1024;

/// An authenticated gateway connection.
#[derive(Clone)]
struct Connection {
    id: ClientId,
    user: AuthUser,
    /// The session token it signed in with.
    session: String,
}

#[derive(Deserialize)]
pub struct GatewayQuery {
    token: Option<String>,
}

/// GET /gateway. Browsers cannot set headers on WebSocket requests, so the
/// session token may also come from the `token` query parameter. Unauthenticated
/// sockets are accepted and immediately closed.
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(query): Query<GatewayQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let token = query
        .token
        .as_deref()
        .or_else(|| auth::session_token(&headers))
        .filter(|t| !t.is_empty());
    let user = match token {
        Some(token) => auth::authenticate(&state.db, token)
            .await
            .ok()
            .map(|user| (user, token.to_string())),
        None => None,
    };
    ws.read_buffer_size(READ_BUFFER)
        .on_upgrade(move |socket| async move {
            if let Some((user, session)) = user {
                run(socket, state, user, session).await;
            }
        })
}

async fn run(socket: WebSocket, state: Arc<AppState>, user: AuthUser, session: String) {
    let conn = Connection {
        id: state.gateway.next_client_id(),
        user,
        session: session.clone(),
    };
    let (sink, mut stream) = socket.split();
    let (outbox, rx) = Outbox::new(state.config.gateway_outbox_limit);
    presence::connect(&state, &conn, outbox.clone()).await;
    state.gateway.set_session(conn.id, session.clone()).await;
    close_if_signed_out(&state, &session, &outbox).await;

    let mut send_task = tokio::spawn(write_events(sink, rx));
    let mut recv_task = tokio::spawn({
        let state = state.clone();
        let conn = conn.clone();
        async move {
            while let Some(Ok(message)) = stream.next().await {
                match message {
                    Message::Text(text) => match serde_json::from_str(&text) {
                        Ok(event) => dispatch(&state, &conn, event).await,
                        Err(e) => tracing::debug!("Ignoring unreadable gateway event: {e}"),
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    });

    // The connection is over when either direction ends; stop the other so no
    // events are handled for a client that is no longer registered. It is also
    // over when the client stops reading and falls too far behind: dropping the
    // socket closes it, and the client reconnects and loads what it missed.
    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
        () = outbox.overflowed() => {
            if outbox.revoked() {
                tracing::info!("Closing a connection of {}: its session was signed out", conn.user.id);
            } else {
                tracing::warn!(
                    "Closing a connection of {}: it stopped reading its events",
                    conn.user.id
                );
            }
            send_task.abort();
            recv_task.abort();
        }
    }
    presence::disconnect(&state, &conn).await;
}

/// Closes a connection whose session is gone. One signed out between authenticating and
/// registering wasn't among the connections the sign-out closed (Gateway::close_sessions), so
/// each connection checks once it is registered.
pub async fn close_if_signed_out(state: &AppState, session: &str, outbox: &Outbox) {
    let alive: bool = sqlx::query_scalar(r#"SELECT EXISTS(SELECT 1 FROM "session" WHERE token = ?)"#)
        .bind(session)
        .fetch_one(&state.db)
        .await
        .unwrap_or(true);
    if !alive {
        outbox.close();
    }
}

/// Writes the connection's queued events to its socket. What is already queued
/// goes out in one write: a burst (the presence list on connect, typing) costs one
/// flush rather than one per event.
async fn write_events(mut sink: SplitSink<WebSocket, Message>, mut rx: OutboxReceiver) {
    while let Some(mut text) = rx.recv().await {
        loop {
            if sink.feed(Message::Text(text)).await.is_err() {
                return;
            }
            match rx.try_recv() {
                Ok(next) => text = next,
                Err(_) => break,
            }
        }
        if sink.flush().await.is_err() {
            return;
        }
    }
}

async fn dispatch(state: &Arc<AppState>, conn: &Connection, event: ClientEvent) {
    let result = match event {
        ClientEvent::JoinChannel { channel_id } => {
            chat::join_channel(state, conn, channel_id).await
        }
        ClientEvent::LeaveChannel { channel_id } => {
            state
                .gateway
                .channel_subs
                .remove(&channel_id, conn.id)
                .await;
            Ok(())
        }
        ClientEvent::JoinDm { dm_channel_id } => dm::join_dm(state, conn, dm_channel_id).await,
        ClientEvent::LeaveDm { dm_channel_id } => {
            state.gateway.dm_subs.remove(&dm_channel_id, conn.id).await;
            Ok(())
        }
        // Polls: a message that is a poll.
        ClientEvent::SendMessage {
            channel_id,
            attachment_ids,
            poll: Some(poll),
            ..
        } => polls::send_poll(state, conn, channel_id, poll, attachment_ids).await,
        ClientEvent::SendMessage {
            channel_id,
            content,
            attachment_ids,
            ..
        } => chat::send_message(state, conn, channel_id, content, attachment_ids).await,
        ClientEvent::EditMessage {
            message_id,
            content,
        } => chat::edit_message(state, conn, message_id, content).await,
        ClientEvent::DeleteMessage { message_id } => {
            chat::delete_message(state, conn, message_id).await
        }
        ClientEvent::SuppressEmbeds { message_id } => {
            chat::suppress_embeds(state, conn, message_id).await
        }
        ClientEvent::TypingStart { channel_id } => {
            chat::typing(state, conn, channel_id, true).await
        }
        ClientEvent::TypingStop { channel_id } => {
            chat::typing(state, conn, channel_id, false).await
        }
        ClientEvent::AddReaction { message_id, emoji } => {
            chat::add_reaction(state, conn, message_id, emoji).await
        }
        ClientEvent::RemoveReaction { message_id, emoji } => {
            chat::remove_reaction(state, conn, message_id, emoji).await
        }
        ClientEvent::SendDm {
            dm_channel_id,
            ciphertext,
            mls_epoch,
            id,
        } => dm::send_dm(state, conn, dm_channel_id, ciphertext, mls_epoch, id).await,
        ClientEvent::VoiceStateUpdate {
            channel_id,
            action,
            e2ee,
        } => voice::voice_state(state, conn, &channel_id, &action, e2ee).await,
        ClientEvent::PlaySound {
            channel_id,
            sound_id,
        } => voice::play_sound(state, conn, channel_id, sound_id).await,
        ClientEvent::RoomKnock { channel_id } => voice::room_knock(state, conn, channel_id).await,
        ClientEvent::SpotifyPlaybackControl(playback) => {
            spotify::playback_control(state, conn, playback).await
        }
        ClientEvent::UpdateActivity { activity } => {
            presence::update_activity(state, conn, activity).await;
            Ok(())
        }
        ClientEvent::UpdateStatus { status } => {
            presence::update_status(state, conn, status).await;
            Ok(())
        }
        ClientEvent::E2eeKeyPackage {
            channel_id,
            key_package,
        }
        | ClientEvent::E2eeReset {
            channel_id,
            key_package,
        } => {
            let relay = &state.gateway.e2ee;
            relay.key_package(&channel_id, &conn.user.id, conn.id, key_package);
            Ok(())
        }
        ClientEvent::E2eeCommit {
            channel_id,
            epoch,
            commit,
            welcome,
        } => {
            let relay = &state.gateway.e2ee;
            relay.commit(&channel_id, &conn.user.id, conn.id, epoch, commit, welcome);
            Ok(())
        }
        ClientEvent::E2eeReady { channel_id, epoch } => {
            let relay = &state.gateway.e2ee;
            relay.ready(&channel_id, &conn.user.id, conn.id, epoch);
            Ok(())
        }
        ClientEvent::DmLink { to, payload } => {
            dm::relay_link(state, conn, to, payload).await;
            Ok(())
        }
        // Pins
        ClientEvent::PinMessage { message_id } => {
            pins::set_pinned(state, conn, message_id, true).await
        }
        ClientEvent::UnpinMessage { message_id } => {
            pins::set_pinned(state, conn, message_id, false).await
        }
        // Forwarding
        ClientEvent::ForwardMessage {
            message_id,
            channel_id,
            snapshot,
        } => forward::forward_message(state, conn, message_id, channel_id, snapshot).await,
        // Polls.
        ClientEvent::PollVote {
            message_id,
            answers,
        } => polls::vote(state, conn, message_id, answers).await,
        ClientEvent::PollEnd { message_id } => polls::end(state, conn, message_id).await,
        ClientEvent::Ping => Ok(()),
    };
    if let Err(e) = result {
        tracing::error!("Gateway event from {} failed: {e}", conn.user.id);
    }
}
