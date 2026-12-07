//! Sending a channel message, over the gateway (`send_message`, a poll included) or REST
//! (`POST /api/channels/{id}/messages`): the checks, storing it, its thread's bookkeeping, sending
//! it to the channel, pushing it, and unfurling its links (or timing its poll).
//!
//! A send may carry a nonce, which makes it safe to repeat (a phone resending what it never saw
//! acknowledged): for two minutes the server remembers which message each user's nonce stored, and
//! the same nonce again stores nothing and answers with that message.

use axum::http::StatusCode;
use serde::{Deserialize, Deserializer};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::OnceCell;

use crate::embeds::urls::message_links;
use crate::membership;
use crate::models::{message_with_attachments, Message, MessageWithAttachments};
use crate::polls::{self, NewPoll, ValidPoll};
use crate::routes::auth::is_test_deployment;
use crate::routes::stickers;
use crate::threads;
use crate::validation::validate_message_content;
use crate::ws::events::ServerEvent;
use crate::AppState;

const MAX_NONCE_LEN: usize = 64;

/// A nonce as a send may carry one: 1 to 64 of `[A-Za-z0-9_-]`.
pub fn valid_nonce(nonce: &str) -> bool {
    (1..=MAX_NONCE_LEN).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Reads a send's `nonce`: a valid one, else none. Anything else (too long, other characters, not
/// a string) is ignored, and the message is sent as if it had none.
pub fn lenient_nonce<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(
        match Option::<serde_json::Value>::deserialize(deserializer)? {
            Some(serde_json::Value::String(nonce)) if valid_nonce(&nonce) => Some(nonce),
            _ => None,
        },
    )
}

/// A send that was refused, as REST answers it (and the gateway's `error` says it).
#[derive(Debug)]
pub struct Refused {
    pub status: StatusCode,
    pub message: String,
}

impl Refused {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn not_saved() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save message")
    }
}

/// What a send did.
pub enum Sent {
    /// Stored now and sent to the channel.
    New(MessageWithAttachments),
    /// The nonce named a message sent in the last two minutes: nothing was stored.
    Again(MessageWithAttachments),
}

/// The message a send's nonce stored: none while storing it failed. Later sends with the same
/// nonce wait for the first to know it.
type Stored = Arc<OnceCell<Option<String>>>;

/// The last two minutes' nonces, by user.
#[derive(Default)]
pub struct Nonces(Mutex<HashMap<(String, String), (Instant, Stored)>>);

impl Nonces {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<(String, String), (Instant, Stored)>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The nonce's message, known or on its way, or a fresh claim on it. Forgets nonces older
    /// than `ttl` on the way.
    fn claim(&self, user_id: &str, nonce: &str, ttl: Duration) -> Stored {
        let now = Instant::now();
        let mut nonces = self.lock();
        nonces.retain(|_, (at, _)| now.duration_since(*at) < ttl);
        let (_, stored) = nonces
            .entry((user_id.to_string(), nonce.to_string()))
            .or_insert_with(|| (now, Stored::default()));
        Arc::clone(stored)
    }

    /// Forgets a nonce whose message couldn't be stored, so another try stores it.
    fn forget(&self, user_id: &str, nonce: &str, stored: &Stored) {
        let mut nonces = self.lock();
        let key = (user_id.to_string(), nonce.to_string());
        if nonces
            .get(&key)
            .is_some_and(|(_, claimed)| Arc::ptr_eq(claimed, stored))
        {
            nonces.remove(&key);
        }
    }
}

/// What a send carries: text (with the sender's pending uploads), or a poll.
pub struct Outgoing {
    pub channel_id: String,
    pub content: String,
    pub attachment_ids: Vec<String>,
    /// A poll (crate::polls): the message's content is then its question.
    pub poll: Option<NewPoll>,
}

/// A message just stored, with what sending it out takes.
struct Fresh {
    sent: MessageWithAttachments,
    /// What it did to its thread, if it is in one (crate::threads).
    thread: Option<threads::Activity>,
    /// A poll's end, to time (its links aren't unfurled: the card shows the question).
    poll_ends: Option<String>,
}

/// Sends a message to the channel as `sender_id`, if they belong to its server: text (a sticker
/// only from the channel's server's set) stored, indexed for search, with the sender's pending
/// uploads among `attachment_ids` as its attachments; or a poll. Then it goes to the channel's
/// subscribers (with `nonce`), its thread's line is updated, the members away are pushed
/// (crate::push), and its links unfurled or its poll timed. A nonce the sender used in the last
/// two minutes stores nothing and gives back that message instead.
pub async fn send(
    state: &Arc<AppState>,
    sender_id: &str,
    outgoing: Outgoing,
    nonce: Option<String>,
) -> Result<Sent, Refused> {
    let Outgoing {
        channel_id,
        content,
        attachment_ids,
        poll,
    } = outgoing;
    let bad = |message: &str| Refused::new(StatusCode::BAD_REQUEST, message);
    // Checked as a message is: a poll by its question and answers, which carry no files.
    let poll = match poll {
        Some(poll) => {
            let poll = poll
                .validate(is_test_deployment(&state.config.auth_secret))
                .map_err(bad)?;
            if !attachment_ids.is_empty() {
                return Err(bad("A poll can't carry files"));
            }
            Some(poll)
        }
        None => {
            validate_message_content(&content).map_err(|e| bad(&e))?;
            None
        }
    };
    match membership::can_access_channel(&state.db, sender_id, &channel_id).await {
        Ok(Some(true)) => {}
        Ok(Some(false)) => {
            return Err(Refused::new(
                StatusCode::FORBIDDEN,
                "Not a member of this server",
            ))
        }
        Ok(None) => return Err(Refused::new(StatusCode::NOT_FOUND, "Channel not found")),
        Err(e) => {
            tracing::error!("Checking whether {sender_id} may send in {channel_id}: {e}");
            return Err(Refused::not_saved());
        }
    }
    if let Some(sticker) = poll
        .is_none()
        .then(|| stickers::sticker_in(&content))
        .flatten()
    {
        match stickers::usable_in_channel(&state.db, sticker, &channel_id).await {
            Ok(true) => {}
            Ok(false) => return Err(bad("That sticker isn't in this server")),
            Err(e) => {
                tracing::error!("Checking a sticker for {channel_id}: {e}");
                return Err(Refused::not_saved());
            }
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    let db = &state.db;
    let sender = sender_id.to_string();
    let make = || async move {
        match poll {
            Some(poll) => store_poll(db, id, channel_id, sender, poll).await,
            None => {
                let message = Message {
                    id,
                    channel_id,
                    sender_id: sender,
                    content,
                    created_at: chrono::Utc::now().to_rfc3339(),
                    edited_at: None,
                    embeds: None,
                    suppress_embeds: false,
                    pinned_at: None,
                    pinned_by: None,
                    forward: None,
                    poll: None,
                };
                store(db, message, &attachment_ids).await
            }
        }
    };

    let Some(nonce) = nonce else {
        let fresh = make().await.ok_or_else(Refused::not_saved)?;
        deliver(state, &fresh, None).await;
        return Ok(Sent::New(fresh.sent));
    };

    let stored = state
        .sent_nonces
        .claim(sender_id, &nonce, state.config.send_nonce_ttl);
    let mut fresh = None;
    let fresh_slot = &mut fresh;
    let id = stored
        .get_or_init(|| async move {
            let made = make().await?;
            let id = made.sent.message.id.clone();
            *fresh_slot = Some(made);
            Some(id)
        })
        .await
        .clone();
    if let Some(fresh) = fresh {
        deliver(state, &fresh, Some(nonce)).await;
        return Ok(Sent::New(fresh.sent));
    }

    let Some(id) = id else {
        state.sent_nonces.forget(sender_id, &nonce, &stored);
        return Err(Refused::not_saved());
    };
    match message_with_attachments(&state.db, &id, sender_id).await {
        Ok(Some(sent)) => Ok(Sent::Again(sent)),
        // Deleted since.
        Ok(None) => Err(Refused::new(StatusCode::NOT_FOUND, "Message not found")),
        Err(e) => {
            tracing::error!("Loading message {id} for a repeated send: {e}");
            Err(Refused::not_saved())
        }
    }
}

/// Sends a message just stored to the channel's subscribers (its thread's line first) and pushes
/// it to the members away (crate::push), then unfurls its links or times its poll.
async fn deliver(state: &Arc<AppState>, fresh: &Fresh, nonce: Option<String>) {
    let message = &fresh.sent.message;
    if let Some(activity) = &fresh.thread {
        threads::announce_message(state, activity).await;
    }
    let event = ServerEvent::Message {
        message: Box::new(message.clone()),
        attachments: fresh.sent.attachments.clone(),
        nonce,
    };
    state
        .gateway
        .broadcast_channel(&message.channel_id, &event, None)
        .await;
    crate::push::Push::channel_message(state, message);
    match &fresh.poll_ends {
        Some(ends_at) => polls::schedule(state, message.id.clone(), ends_at.clone()),
        None => unfurl_in_background(
            state,
            message.id.clone(),
            message.channel_id.clone(),
            message.content.clone(),
        ),
    }
}

/// Saves a text message, indexes it for search, claims the sender's pending uploads as its
/// attachments and counts it in its thread. A failure is logged and stores nothing.
async fn store(db: &SqlitePool, message: Message, attachment_ids: &[String]) -> Option<Fresh> {
    let stored = store_message(db, &message, attachment_ids).await;
    match stored {
        Ok((attachments, thread)) => Some(Fresh {
            sent: MessageWithAttachments {
                message,
                attachments,
                thread: None,
            },
            thread,
            poll_ends: None,
        }),
        Err(e) => {
            tracing::error!("Saving message in {}: {e}", message.channel_id);
            None
        }
    }
}

/// Saves a poll (crate::polls::create). A failure is logged and stores nothing.
async fn store_poll(
    db: &SqlitePool,
    id: String,
    channel_id: String,
    sender_id: String,
    poll: ValidPoll,
) -> Option<Fresh> {
    match polls::create(db, id, channel_id, sender_id, poll).await {
        Ok(message) => Some(Fresh {
            poll_ends: message.poll.as_ref().map(|p| p.ends_at.clone()),
            sent: MessageWithAttachments {
                message,
                attachments: Vec::new(),
                thread: None,
            },
            thread: None,
        }),
        Err(e) => {
            tracing::error!("Saving a poll: {e}");
            None
        }
    }
}

async fn store_message(
    db: &SqlitePool,
    message: &Message,
    attachment_ids: &[String],
) -> sqlx::Result<(Vec<crate::models::Attachment>, Option<threads::Activity>)> {
    let mut tx = db.begin().await?;
    sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&message.id)
        .bind(&message.channel_id)
        .bind(&message.sender_id)
        .bind(&message.content)
        .bind(&message.created_at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&message.id)
        .bind(&message.content)
        .execute(&mut *tx)
        .await?;

    let mut attachments = Vec::new();
    if !attachment_ids.is_empty() {
        for attachment_id in attachment_ids {
            sqlx::query(
                "UPDATE attachments SET message_id = ? WHERE id = ? AND uploader_id = ? AND message_id IS NULL",
            )
            .bind(&message.id)
            .bind(attachment_id)
            .bind(&message.sender_id)
            .execute(&mut *tx)
            .await?;
        }
        attachments = sqlx::query_as("SELECT * FROM attachments WHERE message_id = ?")
            .bind(&message.id)
            .fetch_all(&mut *tx)
            .await?;
    }
    let thread = threads::record_message(&mut tx, message).await?;
    tx.commit().await?;
    Ok((attachments, thread))
}

/// Unfurls a message's links after it has gone out, then stores its embeds and
/// sends them to the channel. Nothing is sent if the message was edited or its
/// embeds removed in the meantime.
pub(crate) fn unfurl_in_background(
    state: &Arc<AppState>,
    message_id: String,
    channel_id: String,
    content: String,
) {
    let links = message_links(&content);
    if links.is_empty() {
        return;
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let suppressed: Option<bool> =
            sqlx::query_scalar("SELECT suppress_embeds FROM messages WHERE id = ?")
                .bind(&message_id)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
        if suppressed != Some(false) {
            return;
        }
        let embeds = state.embeds.unfurl_all(&links).await;
        let Ok(json) = serde_json::to_string(&embeds) else {
            return;
        };
        let stored = sqlx::query(
            "UPDATE messages SET embeds = ? WHERE id = ? AND content = ? AND suppress_embeds = 0",
        )
        .bind(json)
        .bind(&message_id)
        .bind(&content)
        .execute(&state.db)
        .await;
        match stored {
            Ok(done) if done.rows_affected() == 1 => {}
            Ok(_) => return,
            Err(e) => {
                tracing::warn!("Storing embeds for {message_id}: {e}");
                return;
            }
        }
        let event = ServerEvent::MessageEmbeds {
            message_id,
            channel_id: channel_id.clone(),
            embeds,
            suppress_embeds: false,
        };
        state
            .gateway
            .broadcast_channel(&channel_id, &event, None)
            .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonces_are_short_words() {
        assert!(valid_nonce("a"));
        assert!(valid_nonce("Send_42-retry"));
        assert!(valid_nonce(&"x".repeat(64)));
        assert!(!valid_nonce(""));
        assert!(!valid_nonce(&"x".repeat(65)));
        assert!(!valid_nonce("has space"));
        assert!(!valid_nonce("dot.ted"));
        assert!(!valid_nonce("é"));
    }

    #[test]
    fn a_repeat_waits_on_the_first_claim_until_it_expires() {
        let nonces = Nonces::default();
        let ttl = Duration::from_secs(120);
        let first = nonces.claim("u1", "n1", ttl);
        assert!(Arc::ptr_eq(&first, &nonces.claim("u1", "n1", ttl)));
        // Per user.
        assert!(!Arc::ptr_eq(&first, &nonces.claim("u2", "n1", ttl)));
        // A failed send is forgotten; only its own claim can be.
        let other = nonces.claim("u1", "n2", ttl);
        nonces.forget("u1", "n1", &other);
        assert!(Arc::ptr_eq(&first, &nonces.claim("u1", "n1", ttl)));
        nonces.forget("u1", "n1", &first);
        assert!(!Arc::ptr_eq(&first, &nonces.claim("u1", "n1", ttl)));
        // Past the two minutes, a nonce is new again.
        let again = nonces.claim("u1", "n3", ttl);
        assert!(!Arc::ptr_eq(
            &again,
            &nonces.claim("u1", "n3", Duration::ZERO)
        ));
    }
}
