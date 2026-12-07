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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::auth::{self, AuthUser};
use crate::read_states;
use crate::sending::Outgoing;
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

    let heard = Arc::new(Heard::new());
    let mut send_task = tokio::spawn(write_events(sink, rx, state.config.gateway_ping_every));
    let mut recv_task = tokio::spawn({
        let state = state.clone();
        let conn = conn.clone();
        let heard = heard.clone();
        async move {
            while let Some(Ok(message)) = stream.next().await {
                heard.now();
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
    // over when the client stops reading and falls too far behind, or when
    // nothing has come from it (not even a pong) for the silence limit: a phone
    // that slept or changed networks without closing. Dropping the socket closes
    // it, and the client reconnects and loads what it missed.
    let silence_limit = state.config.gateway_silence_limit;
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
        () = heard.silent_for(silence_limit) => {
            tracing::info!(
                "Closing a connection of {}: nothing heard from it for {silence_limit:?}",
                conn.user.id
            );
            send_task.abort();
            recv_task.abort();
        }
    }
    // A signed-out session's connection leaves its call at once; any other that ends has
    // dropped, and keeps its seat for a while (voice::hold_after_drop).
    presence::disconnect(&state, &conn, outbox.revoked()).await;
}

/// When a connection last sent anything, a frame of any kind.
struct Heard {
    since: tokio::time::Instant,
    /// Milliseconds after `since`.
    last: AtomicU64,
}

impl Heard {
    fn new() -> Self {
        Self {
            since: tokio::time::Instant::now(),
            last: AtomicU64::new(0),
        }
    }

    fn now(&self) {
        let elapsed = u64::try_from(self.since.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.last.store(elapsed, Ordering::Relaxed);
    }

    /// Resolves once nothing has been heard for `limit`.
    async fn silent_for(&self, limit: Duration) {
        loop {
            let last = self.last.load(Ordering::Relaxed);
            tokio::time::sleep_until(self.since + Duration::from_millis(last) + limit).await;
            if self.last.load(Ordering::Relaxed) == last {
                return;
            }
        }
    }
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

/// Writes the connection's queued events to its socket, and a WebSocket ping every `ping_every`,
/// which a live client answers. What is already queued goes out in one write: a burst (the
/// presence list on connect, typing) costs one flush rather than one per event.
async fn write_events(
    mut sink: SplitSink<WebSocket, Message>,
    mut rx: OutboxReceiver,
    ping_every: Duration,
) {
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + ping_every, ping_every);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            queued = rx.recv() => {
                let Some(mut text) = queued else { return };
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
            _ = ping.tick() => {
                if sink.send(Message::Ping(Default::default())).await.is_err() {
                    return;
                }
            }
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
        // Text or a poll, through one send path (crate::sending).
        ClientEvent::SendMessage {
            channel_id,
            content,
            attachment_ids,
            poll,
            nonce,
        } => {
            let outgoing = Outgoing {
                channel_id,
                content,
                attachment_ids,
                poll,
            };
            chat::send_message(state, conn, outgoing, nonce).await;
            Ok(())
        }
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
        ClientEvent::Ack {
            channel_id,
            message_id,
        } => {
            // One that doesn't fit (no such message there, not the user's channel) is ignored.
            match read_states::ack_and_announce(state, &conn.user.id, &channel_id, &message_id)
                .await
            {
                Err(read_states::AckRefused::Db(e)) => Err(e),
                _ => Ok(()),
            }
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
            resume,
        } => voice::voice_state(state, conn, &channel_id, &action, e2ee, resume).await,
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
