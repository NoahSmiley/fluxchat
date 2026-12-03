mod chat;
mod dm;
mod e2ee;
mod keys;
mod lifecycle;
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
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::Arc;
use tokio::sync::mpsc;

use crate::auth::{self, AuthUser};
use crate::ws::events::ClientEvent;
use crate::ws::gateway::ClientId;
use crate::AppState;

pub use voice::remove_from_voice;

/// An authenticated gateway connection.
#[derive(Clone)]
struct Connection {
    id: ClientId,
    user: AuthUser,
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
        Some(token) => auth::authenticate(&state.db, token).await.ok(),
        None => None,
    };
    ws.on_upgrade(move |socket| async move {
        if let Some(user) = user {
            run(socket, state, user).await;
        }
    })
}

async fn run(socket: WebSocket, state: Arc<AppState>, user: AuthUser) {
    let conn = Connection {
        id: state.gateway.next_client_id(),
        user,
    };
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    lifecycle::connect(&state, &conn, tx).await;

    let mut send_task = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });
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
    // events are handled for a client that is no longer registered.
    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
    }
    lifecycle::disconnect(&state, &conn).await;
}

async fn dispatch(state: &Arc<AppState>, conn: &Connection, event: ClientEvent) {
    let result = match event {
        ClientEvent::JoinChannel { channel_id } => {
            chat::join_channel(state, conn, channel_id).await
        }
        ClientEvent::LeaveChannel { channel_id } => {
            state
                .gateway
                .unsubscribe_channel(conn.id, &channel_id)
                .await;
            Ok(())
        }
        ClientEvent::JoinDm { dm_channel_id } => {
            state.gateway.subscribe_dm(conn.id, &dm_channel_id).await;
            Ok(())
        }
        ClientEvent::LeaveDm { dm_channel_id } => {
            state.gateway.unsubscribe_dm(conn.id, &dm_channel_id).await;
            Ok(())
        }
        ClientEvent::SendMessage {
            channel_id,
            content,
            attachment_ids,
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
            chat::typing(state, conn, channel_id, true).await;
            Ok(())
        }
        ClientEvent::TypingStop { channel_id } => {
            chat::typing(state, conn, channel_id, false).await;
            Ok(())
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
        } => dm::send_dm(state, conn, dm_channel_id, ciphertext, mls_epoch).await,
        ClientEvent::VoiceStateUpdate {
            channel_id,
            action,
            e2ee,
        } => voice::voice_state(state, conn, &channel_id, &action, e2ee).await,
        ClientEvent::VoiceDrinkUpdate {
            channel_id,
            drink_count,
        } => {
            voice::drink_update(state, conn, channel_id, drink_count).await;
            Ok(())
        }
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
        ClientEvent::ShareServerKey {
            server_id,
            user_id,
            encrypted_key,
        } => keys::share_server_key(state, conn, server_id, user_id, encrypted_key).await,
        ClientEvent::RequestServerKey { server_id } => {
            keys::request_server_key(state, conn, server_id).await
        }
        ClientEvent::E2eeKeyPackage {
            channel_id,
            key_package,
        }
        | ClientEvent::E2eeReset {
            channel_id,
            key_package,
        } => {
            e2ee::key_package(state, conn, &channel_id, key_package);
            Ok(())
        }
        ClientEvent::E2eeCommit {
            channel_id,
            epoch,
            commit,
            welcome,
        } => {
            e2ee::commit(state, conn, &channel_id, epoch, commit, welcome);
            Ok(())
        }
        ClientEvent::E2eeReady { channel_id, epoch } => {
            e2ee::ready(state, conn, &channel_id, epoch);
            Ok(())
        }
        ClientEvent::Ping => Ok(()),
    };
    if let Err(e) = result {
        tracing::error!("Gateway event from {} failed: {e}", conn.user.id);
    }
}
