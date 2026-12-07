//! Push notifications to the iPhone app through Apple's push service (APNs).
//!
//! The app registers its device token per session (`push_devices`, routes::push). After a channel
//! message or DM goes out, the people the rules pick (rules.rs) who have a device are sent a
//! notification carrying ids only, never the message's text: the app's notification extension
//! fetches the message (and decrypts a DM) on the phone. When someone reads (on any device) or
//! changes what their badge counts, each phone of theirs showing another count is sent the new
//! one. Each goes over HTTP/2 with a provider token (jwt.rs). Without the key settings push is off.

pub mod jwt;
pub mod rules;

use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::sync::Arc;
use std::time::Duration;

use crate::config::ApnsConfig;
use crate::models::{DmMessage, Message};
use crate::AppState;
use jwt::ProviderToken;
use rules::{Candidate, ChannelMessage};

const PRODUCTION: &str = "https://api.push.apple.com";
const SANDBOX: &str = "https://api.sandbox.push.apple.com";

/// What a notification is about, as the app's extension reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Message,
    Dm,
}

/// A notification's payload: ids and the badge, no text. `thread-id` groups a channel's (or
/// DM's) notifications; `mutable-content` lets the extension fill in the message. The alert is
/// what shows if it can't (the system heads it with the app's name already), and `category` gives
/// it its actions either way (Reply and Mark as read; a DM's only Mark as read).
pub fn payload(kind: Kind, channel_id: &str, message_id: &str, badge: i64) -> Value {
    let kind = match kind {
        Kind::Message => "message",
        Kind::Dm => "dm",
    };
    json!({
        "aps": {
            "alert": {"body": "New message"},
            "sound": "default",
            "mutable-content": 1,
            "thread-id": channel_id,
            "category": kind,
            "badge": badge,
        },
        "flux": {"kind": kind, "channelId": channel_id, "messageId": message_id},
    })
}

/// Where someone read to: a channel or DM, up to a message's time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Read {
    pub channel_id: String,
    pub last_read_at: String,
}

/// A badge update: the person's new count, and no alert, so nothing shows. After a read it names
/// what was read, and `content-available` wakes the app to take back the notifications that read
/// covers (the system sets the badge either way).
pub fn badge_payload(badge: i64, read: Option<&Read>) -> Value {
    match read {
        Some(read) => json!({
            "aps": {"badge": badge, "content-available": 1},
            "flux": {"kind": "read", "channelId": read.channel_id, "lastReadAt": read.last_read_at},
        }),
        None => json!({"aps": {"badge": badge}, "flux": {"kind": "badge"}}),
    }
}

/// Where a device's pushes go: Apple's production or sandbox host, by the environment the app
/// was built for, unless `APNS_ORIGIN` names another (tests).
pub fn origin<'a>(environment: &str, configured: Option<&'a str>) -> &'a str {
    match (configured, environment) {
        (Some(origin), _) => origin,
        (None, "production") => PRODUCTION,
        (None, _) => SANDBOX,
    }
}

/// The push sender: off without the key settings.
pub struct Push {
    apns: Option<Apns>,
}

struct Apns {
    http: reqwest::Client,
    token: ProviderToken,
    topic: String,
    origin: Option<String>,
}

/// What Apple said to one push.
enum Outcome {
    Sent,
    /// The device is gone (uninstalled, or the token isn't for this app): forget it.
    Gone,
    Failed,
}

#[derive(Deserialize)]
struct Refusal {
    reason: Option<String>,
}

impl Push {
    /// Push as `config` sets it up, or off: said once, at startup.
    pub fn new(config: Option<&ApnsConfig>) -> Self {
        let Some(config) = config else {
            tracing::info!(
                "Push notifications are off: APNS_KEY_PATH, APNS_KEY_ID and APNS_TEAM_ID aren't set"
            );
            return Self { apns: None };
        };
        match Apns::new(config) {
            Ok(apns) => {
                tracing::info!("Push notifications are on for {}", config.topic);
                Self { apns: Some(apns) }
            }
            Err(e) => {
                tracing::error!("Push notifications are off: {e}");
                Self { apns: None }
            }
        }
    }

    pub fn is_on(&self) -> bool {
        self.apns.is_some()
    }

    /// Tells the channel's members whom the rules pick of a message, in the background.
    pub fn channel_message(state: &Arc<AppState>, message: &Message) {
        if !state.push.is_on() {
            return;
        }
        let state = Arc::clone(state);
        let message = message.clone();
        tokio::spawn(async move {
            if let Err(e) = notify_channel(&state, &message).await {
                tracing::warn!("Pushing message {}: {e}", message.id);
            }
        });
    }

    /// Tells the other person in a DM of a message, if the rules pick them, in the background.
    pub fn dm_message(state: &Arc<AppState>, message: &DmMessage, recipient_id: &str) {
        if !state.push.is_on() {
            return;
        }
        let state = Arc::clone(state);
        let (message, recipient_id) = (message.clone(), recipient_id.to_string());
        tokio::spawn(async move {
            if let Err(e) = notify_dm(&state, &message, &recipient_id).await {
                tracing::warn!("Pushing DM {}: {e}", message.id);
            }
        });
    }

    /// After the person read somewhere (`read`) or changed what their badge counts: each of their
    /// phones last given another count gets the new one, in the background.
    pub fn badge_changed(state: &Arc<AppState>, user_id: &str, read: Option<Read>) {
        if !state.push.is_on() {
            return;
        }
        let state = Arc::clone(state);
        let user_id = user_id.to_string();
        tokio::spawn(async move {
            if let Err(e) = update_badges(&state, &user_id, read.as_ref()).await {
                tracing::warn!("Pushing the badge of {user_id}: {e}");
            }
        });
    }
}

impl Apns {
    fn new(config: &ApnsConfig) -> Result<Self, String> {
        let pem = std::fs::read_to_string(&config.key_path)
            .map_err(|e| format!("reading the APNs key {}: {e}", config.key_path))?;
        let token = ProviderToken::from_pem(&pem, &config.key_id, &config.team_id)
            .map_err(|e| format!("the APNs key {}: {e}", config.key_path))?;
        // Apple's push service speaks HTTP/2 only.
        let http = reqwest::Client::builder()
            .use_rustls_tls()
            .http2_prior_knowledge()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("making the APNs client: {e}"))?;
        Ok(Self {
            http,
            token,
            topic: config.topic.clone(),
            origin: config.origin.clone(),
        })
    }

    async fn send(&self, device: &str, environment: &str, payload: &Value) -> Outcome {
        let url = format!(
            "{}/3/device/{device}",
            origin(environment, self.origin.as_deref())
        );
        let sent = self
            .http
            .post(url)
            .bearer_auth(self.token.get())
            .header("apns-push-type", "alert")
            .header("apns-priority", "10")
            .header("apns-topic", &self.topic)
            .json(payload)
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            Err(e) => {
                tracing::warn!("Reaching APNs: {e}");
                return Outcome::Failed;
            }
        };
        let status = response.status().as_u16();
        if status == 200 {
            return Outcome::Sent;
        }
        let reason = response
            .json::<Refusal>()
            .await
            .ok()
            .and_then(|r| r.reason)
            .unwrap_or_default();
        match (status, reason.as_str()) {
            (410, _) | (400, "BadDeviceToken" | "DeviceTokenNotForTopic") => Outcome::Gone,
            (403, "ExpiredProviderToken") => {
                self.token.forget();
                tracing::warn!("APNs refused a push: its provider token had expired");
                Outcome::Failed
            }
            _ => {
                tracing::warn!("APNs refused a push: {status} {reason}");
                Outcome::Failed
            }
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// One of a person's phones.
struct Device {
    token: String,
    /// The APNs environment the app was built for.
    environment: String,
    /// The badge it was last given, if known.
    badge: Option<i64>,
}

/// A person's devices on live sessions.
async fn devices(db: &SqlitePool, user_id: &str) -> sqlx::Result<Vec<Device>> {
    let rows: Vec<(String, String, Option<i64>)> = sqlx::query_as(
        r#"SELECT p.token, p.environment, p.badge FROM push_devices p
           JOIN "session" s ON s.id = p.session_id
           WHERE p.user_id = ? AND s.expiresAt > ?"#,
    )
    .bind(user_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(token, environment, badge)| Device {
            token,
            environment,
            badge,
        })
        .collect())
}

/// Sends `payload` (carrying `badge`) to the device: notes the badge it now shows, or forgets the
/// device if Apple says it is gone.
async fn send_to(
    state: &AppState,
    apns: &Apns,
    user_id: &str,
    device: &Device,
    payload: &Value,
    badge: i64,
) -> sqlx::Result<()> {
    match apns.send(&device.token, &device.environment, payload).await {
        Outcome::Sent => {
            sqlx::query("UPDATE push_devices SET badge = ? WHERE token = ?")
                .bind(badge)
                .bind(&device.token)
                .execute(&state.db)
                .await?;
        }
        Outcome::Gone => {
            sqlx::query("DELETE FROM push_devices WHERE token = ?")
                .bind(&device.token)
                .execute(&state.db)
                .await?;
            tracing::info!("Forgot a push device of {user_id}: APNs says it is gone");
        }
        Outcome::Failed => {}
    }
    Ok(())
}

/// The person's badge now, to each of their phones last given another.
async fn update_badges(state: &AppState, user_id: &str, read: Option<&Read>) -> sqlx::Result<()> {
    let Some(apns) = &state.push.apns else {
        return Ok(());
    };
    let devices = devices(&state.db, user_id).await?;
    if devices.is_empty() {
        return Ok(());
    }
    let username: Option<String> = sqlx::query_scalar(r#"SELECT username FROM "user" WHERE id = ?"#)
        .bind(user_id)
        .fetch_optional(&state.db)
        .await?;
    let Some(username) = username else {
        return Ok(());
    };
    let badge = crate::read_states::badge(&state.db, user_id, &username).await?;
    let payload = badge_payload(badge, read);
    for device in devices.iter().filter(|d| d.badge != Some(badge)) {
        send_to(state, apns, user_id, device, &payload, badge).await?;
    }
    Ok(())
}

/// Someone with a device on a live session, as the rules see them. A DM needs no settings: every
/// DM counts.
async fn candidate(
    state: &AppState,
    user_id: &str,
    username: String,
    status: String,
    settings: Option<String>,
) -> Candidate {
    Candidate {
        username,
        status,
        connected: state.gateway.is_connected(user_id).await,
        settings: settings
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default(),
    }
}

async fn notify_channel(state: &Arc<AppState>, message: &Message) -> sqlx::Result<()> {
    // A thread's message follows its channel's settings (crate::threads): that channel's own, else
    // its category's.
    let thread_of: Option<String> =
        sqlx::query_scalar("SELECT parent_channel_id FROM threads WHERE channel_id = ?")
            .bind(&message.channel_id)
            .fetch_optional(&state.db)
            .await?;
    let settings_channel = thread_of.as_deref().unwrap_or(&message.channel_id);
    let category: Option<String> =
        sqlx::query_scalar("SELECT parent_id FROM channels WHERE id = ?")
            .bind(settings_channel)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    // The channel's members but the sender, with a device on a live session, and whether each
    // follows it (a thread).
    let members: Vec<(String, String, String, Option<String>, bool)> = sqlx::query_as(
        r#"SELECT u.id, u.username, u.status, ns.settings,
                  EXISTS(SELECT 1 FROM thread_members f WHERE f.thread_id = ?1 AND f.user_id = u.id)
           FROM channels c
           JOIN memberships m ON m.server_id = c.server_id
           JOIN "user" u ON u.id = m.user_id
           LEFT JOIN notification_settings ns ON ns.user_id = u.id
           WHERE c.id = ?1 AND u.id != ?2 AND EXISTS (
               SELECT 1 FROM push_devices p JOIN "session" s ON s.id = p.session_id
               WHERE p.user_id = u.id AND s.expiresAt > ?3)"#,
    )
    .bind(&message.channel_id)
    .bind(&message.sender_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .fetch_all(&state.db)
    .await?;

    let seen = ChannelMessage {
        channel_id: settings_channel,
        category_id: category.as_deref(),
        content: &message.content,
    };
    for (user_id, username, status, settings, following) in members {
        let candidate = candidate(state, &user_id, username, status, settings).await;
        let wanted = if thread_of.is_some() {
            rules::wants_thread_message(&candidate, following, &seen, now_ms())
        } else {
            rules::wants_channel_message(&candidate, &seen, now_ms())
        };
        if wanted {
            let at = (&message.channel_id, &message.id);
            deliver(state, &user_id, &candidate.username, Kind::Message, at).await?;
        }
    }
    Ok(())
}

async fn notify_dm(
    state: &Arc<AppState>,
    message: &DmMessage,
    recipient_id: &str,
) -> sqlx::Result<()> {
    let recipient: Option<(String, String)> =
        sqlx::query_as(r#"SELECT username, status FROM "user" WHERE id = ?"#)
            .bind(recipient_id)
            .fetch_optional(&state.db)
            .await?;
    let Some((username, status)) = recipient else {
        return Ok(());
    };
    let candidate = candidate(state, recipient_id, username, status, None).await;
    if rules::wants_dm(&candidate) {
        let at = (&message.dm_channel_id, &message.id);
        deliver(state, recipient_id, &candidate.username, Kind::Dm, at).await?;
    }
    Ok(())
}

/// Sends the notification to each of the person's devices, with their badge
/// (crate::read_states::badge), and forgets the devices Apple says are gone.
async fn deliver(
    state: &AppState,
    user_id: &str,
    username: &str,
    kind: Kind,
    (channel_id, message_id): (&String, &String),
) -> sqlx::Result<()> {
    let Some(apns) = &state.push.apns else {
        return Ok(());
    };
    let devices = devices(&state.db, user_id).await?;
    if devices.is_empty() {
        return Ok(());
    }
    let badge = crate::read_states::badge(&state.db, user_id, username).await?;
    let payload = payload(kind, channel_id, message_id, badge);
    for device in &devices {
        send_to(state, apns, user_id, device, &payload, badge).await?;
    }
    Ok(())
}
