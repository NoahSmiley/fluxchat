//! The voice servers calls can be on: LiveKits, in different homes perhaps, each with its own key
//! and its own upload.
//!
//! The first is the one next to this server (`LIVEKIT_*`), the others come from `VOICE_SERVERS`.
//! Admins choose one for a voice channel or room (`channels.voice_server`), or leave it to the
//! community's default (`servers.voice_server`), or to the first when that is unset too.
//!
//! Everyone in a call has to be on the same one, so a call is placed when its first person asks
//! for a token, and stays there until it is empty, or until an admin picks another for it: then
//! everyone's app is told (`voice_server_changed`) and joins again. The choice gives way to
//! another server only while a call is being placed: when the chosen one doesn't answer, or the
//! first person's app can't reach it ([`Reach`]).
//!
//! With one server none of this does anything: nothing is asked, kept or sent.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use livekit_api::services::room::RoomClient;
use serde::Deserialize;
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::models::Channel;
use crate::voice_access::http_url;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// How long an answer (or none) from a voice server stands before it is asked again.
const HEARD_FOR: Duration = Duration::from_secs(10);
/// How long a voice server has to answer.
const ANSWER_WITHIN: Duration = Duration::from_secs(2);
/// After a token for an empty call, how long the call stays where that token leads: its holder
/// connects to LiveKit before they tell the gateway they joined.
const SETTLING: Duration = Duration::from_secs(15);

/// A LiveKit and how it is reached. No `Debug`: it holds the secret.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceServer {
    /// What the database calls it. Never change one that is in use.
    pub id: String,
    /// What admins see.
    pub name: String,
    /// Where the apps connect (`wss://...`).
    pub url: String,
    /// Where this server calls its API; empty: `url`.
    #[serde(default)]
    pub api_url: String,
    pub api_key: String,
    pub api_secret: String,
    /// The upload its streams may use in all, in kbps (0: no limit). docs/STREAMING.md, "Upload".
    #[serde(default = "default_stream_upload")]
    pub stream_upload_kbps: u32,
}

fn default_stream_upload() -> u32 {
    24_000
}

impl VoiceServer {
    /// LiveKit's RoomService with this server's key, if it has one.
    pub fn client(&self) -> Option<RoomClient> {
        if self.api_key.is_empty() || self.api_secret.is_empty() {
            return None;
        }
        let api = if self.api_url.trim().is_empty() {
            &self.url
        } else {
            &self.api_url
        };
        Some(RoomClient::with_api_key(
            &http_url(api),
            &self.api_key,
            &self.api_secret,
        ))
    }
}

/// `VOICE_SERVERS`: a JSON array of voice servers besides the first, whose id is `first_id`. What
/// is wrong with it is said without quoting it, as it holds secrets.
pub fn parse(json: &str, first_id: &str) -> Result<Vec<VoiceServer>, String> {
    let servers: Vec<VoiceServer> = serde_json::from_str(json).map_err(|e| {
        format!(
            "VOICE_SERVERS isn't a list of voice servers (line {}, column {}): see .env.example",
            e.line(),
            e.column()
        )
    })?;
    let mut ids = vec![first_id];
    for (n, server) in servers.iter().enumerate() {
        let n = n + 1;
        if !is_id(&server.id) {
            return Err(format!(
                "VOICE_SERVERS, server {n}: id must be 1-32 of a-z, 0-9 and -"
            ));
        }
        if ids.contains(&server.id.as_str()) {
            return Err(format!(
                "VOICE_SERVERS, server {n}: the id {} is taken",
                server.id
            ));
        }
        if server.name.trim().is_empty() {
            return Err(format!("VOICE_SERVERS, {}: name is empty", server.id));
        }
        if origin(&server.url).is_none() {
            return Err(format!(
                "VOICE_SERVERS, {}: url must be wss://... (or ws://...)",
                server.id
            ));
        }
        if server.api_key.is_empty() || server.api_secret.is_empty() {
            return Err(format!(
                "VOICE_SERVERS, {}: apiKey and apiSecret are needed",
                server.id
            ));
        }
        ids.push(&server.id);
    }
    Ok(servers)
}

pub fn is_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A WebSocket address's scheme, host and port.
fn origin(url: &str) -> Option<(String, String, u16)> {
    let url = url::Url::parse(url).ok()?;
    if !matches!(url.scheme(), "ws" | "wss") {
        return None;
    }
    Some((
        url.scheme().into(),
        url.host_str()?.into(),
        url.port_or_known_default()?,
    ))
}

/// Which voice servers an app can connect to. The desktop app only reaches the addresses it was
/// built with (tauri.conf.json, `connect-src`), and says which with every token it asks for.
pub enum Reach {
    /// Said nothing: from before there were several. It reaches the first.
    First,
    /// These addresses, and the first.
    These(Vec<String>),
    Any,
}

impl Reach {
    /// From a token request's `voiceHosts`: addresses, or `*` for any.
    pub fn of(hosts: Option<Vec<String>>) -> Self {
        match hosts {
            None => Self::First,
            Some(hosts) if hosts.iter().any(|h| h == "*") => Self::Any,
            Some(hosts) => Self::These(hosts),
        }
    }

    fn reaches(&self, server: &VoiceServer) -> bool {
        match self {
            Self::First => false,
            Self::Any => true,
            Self::These(hosts) => {
                let to = origin(&server.url);
                to.is_some() && hosts.iter().any(|host| origin(host) == to)
            }
        }
    }
}

/// Where a call is.
#[derive(Clone)]
struct Place {
    server_id: String,
    /// From before a restart: its people are still on it, but not back on the gateway yet.
    restored: bool,
}

/// The voice servers there are, and the one each call is on.
pub struct VoiceServers {
    /// The first is this server's own.
    list: Vec<VoiceServer>,
    /// Held while a call is being placed or moved, so two people joining at once get one place.
    placing: tokio::sync::Mutex<()>,
    /// By channel id.
    places: Mutex<HashMap<String, Place>>,
    /// Whether each server answered, and when it was asked.
    heard: Mutex<HashMap<String, (Instant, bool)>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl VoiceServers {
    pub fn new(first: VoiceServer, others: Vec<VoiceServer>) -> Self {
        Self {
            list: std::iter::once(first).chain(others).collect(),
            placing: tokio::sync::Mutex::default(),
            places: Mutex::default(),
            heard: Mutex::default(),
        }
    }

    pub fn all(&self) -> &[VoiceServer] {
        &self.list
    }

    pub fn first(&self) -> &VoiceServer {
        &self.list[0]
    }

    pub fn get(&self, id: &str) -> Option<&VoiceServer> {
        self.list.iter().find(|server| server.id == id)
    }

    /// The server `channel_id`'s call is on: the first unless it was placed elsewhere.
    pub fn of_call(&self, channel_id: &str) -> &VoiceServer {
        self.placed(channel_id)
            .map_or_else(|| self.first(), |(server, _)| server)
    }

    /// Whether `channel_id`'s call may be on `server_id`: it is, or it was never placed.
    pub fn may_be_on(&self, channel_id: &str, server_id: &str) -> bool {
        self.placed(channel_id)
            .is_none_or(|(server, _)| server.id == server_id)
    }

    /// Where the call was placed, if that server is still there, and whether before a restart.
    fn placed(&self, channel_id: &str) -> Option<(&VoiceServer, bool)> {
        let place = lock(&self.places).get(channel_id).cloned()?;
        Some((self.get(&place.server_id)?, place.restored))
    }

    pub fn forget(&self, channel_id: &str) {
        lock(&self.places).remove(channel_id);
    }

    /// Takes in where calls were before a restart. Rooms don't outlive one, voice channels do.
    pub async fn restore(&self, db: &SqlitePool) -> sqlx::Result<()> {
        if self.list.len() < 2 {
            return Ok(());
        }
        let placed: Vec<(String, String)> =
            sqlx::query_as("SELECT id, voice_on FROM channels WHERE voice_on IS NOT NULL")
                .fetch_all(db)
                .await?;
        let mut places = lock(&self.places);
        for (channel_id, server_id) in placed {
            places.insert(
                channel_id,
                Place {
                    server_id,
                    restored: true,
                },
            );
        }
        Ok(())
    }

    async fn keep(
        &self,
        db: &SqlitePool,
        channel_id: &str,
        server: &VoiceServer,
    ) -> sqlx::Result<()> {
        sqlx::query("UPDATE channels SET voice_on = ? WHERE id = ?")
            .bind(&server.id)
            .bind(channel_id)
            .execute(db)
            .await?;
        let place = Place {
            server_id: server.id.clone(),
            restored: false,
        };
        lock(&self.places).insert(channel_id.to_string(), place);
        Ok(())
    }

    /// Whether `server` answers its API, as heard within the last [`HEARD_FOR`].
    pub async fn answers(&self, server: &VoiceServer) -> bool {
        let heard = lock(&self.heard).get(&server.id).copied();
        if let Some((at, up)) = heard {
            if at.elapsed() < HEARD_FOR {
                return up;
            }
        }
        let up = match server.client() {
            Some(client) => {
                match tokio::time::timeout(ANSWER_WITHIN, client.list_rooms(Vec::new())).await {
                    Ok(Ok(_)) => true,
                    Ok(Err(e)) => {
                        tracing::warn!("Voice server {}: {e}", server.id);
                        false
                    }
                    Err(_) => {
                        tracing::warn!("Voice server {}: no answer in time", server.id);
                        false
                    }
                }
            }
            None => false,
        };
        lock(&self.heard).insert(server.id.clone(), (Instant::now(), up));
        up
    }

    /// `wanted` for a new call, or the next in the list that `reach` allows and that answers.
    /// When none does, the first of those anyway: the app then says it couldn't connect.
    async fn choose(&self, wanted: &VoiceServer, reach: &Reach) -> &VoiceServer {
        let usable: Vec<&VoiceServer> = self
            .list
            .iter()
            .filter(|s| s.id == wanted.id)
            .chain(self.list.iter().filter(|s| s.id != wanted.id))
            .filter(|s| s.id == self.first().id || reach.reaches(s))
            .collect();
        for server in &usable {
            if self.answers(server).await {
                return server;
            }
        }
        usable.first().copied().unwrap_or_else(|| self.first())
    }
}

/// The server admins want `channel`'s calls on: its own choice, the community's, or the first. A
/// choice that is no longer in the list counts as none.
async fn wanted<'a>(state: &'a AppState, channel: &Channel) -> sqlx::Result<&'a VoiceServer> {
    let servers = &state.voice_servers;
    if let Some(own) = channel
        .voice_server
        .as_deref()
        .and_then(|id| servers.get(id))
    {
        return Ok(own);
    }
    let default: Option<Option<String>> =
        sqlx::query_scalar("SELECT voice_server FROM servers WHERE id = ?")
            .bind(&channel.server_id)
            .fetch_optional(&state.db)
            .await?;
    let default = default.flatten().and_then(|id| servers.get(&id));
    Ok(default.unwrap_or_else(|| servers.first()))
}

/// The server for someone joining `channel`'s call: where the call is, or for an empty one, where
/// it is placed now. 409 when the call is where their app can't follow.
pub async fn place<'a>(
    state: &'a AppState,
    channel: &Channel,
    reach: &Reach,
) -> AppResult<&'a VoiceServer> {
    let servers = &state.voice_servers;
    if servers.list.len() < 2 {
        return Ok(servers.first());
    }
    let _placing = servers.placing.lock().await;
    if let Some((current, restored)) = servers.placed(&channel.id) {
        let occupied = !state
            .gateway
            .voice_channel_participants(&channel.id)
            .await
            .is_empty();
        let settling = state.voice_access.issued_within(&channel.id, SETTLING)
            || (restored && state.voice_access.starting());
        if occupied || (settling && servers.answers(current).await) {
            if current.id == servers.first().id || reach.reaches(current) {
                return Ok(current);
            }
            return Err(AppError::new(
                axum::http::StatusCode::CONFLICT,
                "This call is on a voice server your Flux can't reach yet. Update Flux to join.",
            ));
        }
    }
    let wanted = wanted(state, channel).await?;
    let chosen = servers.choose(wanted, reach).await;
    if chosen.id != wanted.id {
        tracing::warn!(
            "The call in {} goes on {} instead of {}",
            channel.id,
            chosen.id,
            wanted.id
        );
    }
    servers.keep(&state.db, &channel.id, chosen).await?;
    // Counted while still held: someone joining right behind them finds the call settling here.
    state.voice_access.note_issued(&channel.id);
    Ok(chosen)
}

/// `channel`'s own choice changed: a call going on moves there, if that server answers. An empty
/// one is placed anew by the next to join. Whether a call moved.
pub async fn follow_choice(state: &AppState, channel: &Channel) -> AppResult<bool> {
    let servers = &state.voice_servers;
    if servers.list.len() < 2 {
        return Ok(false);
    }
    let _placing = servers.placing.lock().await;
    let Some((current, _)) = servers.placed(&channel.id) else {
        return Ok(false);
    };
    if state
        .gateway
        .voice_channel_participants(&channel.id)
        .await
        .is_empty()
    {
        servers.forget(&channel.id);
        return Ok(false);
    }
    let wanted = wanted(state, channel).await?;
    if wanted.id == current.id || !servers.answers(wanted).await {
        return Ok(false);
    }
    tracing::info!(
        "The call in {} moves from {} to {}",
        channel.id,
        current.id,
        wanted.id
    );
    servers.keep(&state.db, &channel.id, wanted).await?;
    let event = ServerEvent::VoiceServerChanged {
        channel_id: channel.id.clone(),
    };
    state.gateway.broadcast_all(&event).await;
    Ok(true)
}

/// A choice of voice server from a request: `null` clears it, an id must be one there is.
pub fn chosen(servers: &VoiceServers, id: Option<&str>) -> AppResult<Option<String>> {
    match id {
        None => Ok(None),
        Some(id) if servers.get(id).is_some() => Ok(Some(id.to_string())),
        Some(_) => Err(AppError::bad_request("No such voice server")),
    }
}

/// A choice by its name, for the audit log.
pub fn name_of(servers: &VoiceServers, id: Option<&str>) -> Option<String> {
    id.map(|id| {
        servers
            .get(id)
            .map_or(id, |server| &server.name)
            .to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(id: &str, url: &str) -> VoiceServer {
        VoiceServer {
            id: id.into(),
            name: id.into(),
            url: url.into(),
            api_url: String::new(),
            api_key: "key".into(),
            api_secret: "secret".into(),
            stream_upload_kbps: 0,
        }
    }

    #[test]
    fn a_list_is_read_with_its_defaults() {
        let list = parse(
            r#"[{"id":"trevor","name":"Trevor","url":"wss://voice.example","apiKey":"k","apiSecret":"s"},
                {"id":"b","name":"B","url":"ws://10.0.0.2:7880","apiUrl":"http://10.0.0.2:7880","apiKey":"k","apiSecret":"s","streamUploadKbps":0}]"#,
            "main",
        )
        .ok()
        .unwrap();
        assert_eq!(
            (list[0].id.as_str(), list[0].stream_upload_kbps),
            ("trevor", 24_000)
        );
        assert_eq!(
            (list[1].api_url.as_str(), list[1].stream_upload_kbps),
            ("http://10.0.0.2:7880", 0)
        );
        assert!(parse("[]", "main").ok().unwrap().is_empty());
    }

    #[test]
    fn a_bad_list_is_refused_without_quoting_it() {
        let one = |id: &str, url: &str, secret: &str| {
            format!(
                r#"[{{"id":"{id}","name":"N","url":"{url}","apiKey":"k","apiSecret":"{secret}"}}]"#
            )
        };
        for json in [
            one("main", "wss://v.example", "hush"),
            one("Trevor's", "wss://v.example", "hush"),
            one("", "wss://v.example", "hush"),
            one("t", "https://v.example", "hush"),
            one("t", "nonsense", "hush"),
            one("t", "wss://v.example", ""),
            r#"[{"id":"t","name":"N","url":"wss://v.example","apiKey":"k","apiSecret":["hush"]}]"#.into(),
            r#"[{"id":"t","name":"N","url":"wss://v.example","apiKey":"k","apiSecret":"hush","extra":1}]"#.into(),
            "hush".into(),
        ] {
            let error = parse(&json, "main").err().unwrap_or_else(|| panic!("taken: {json}"));
            assert!(error.contains("VOICE_SERVERS") && !error.contains("hush"), "{error}");
        }
    }

    #[test]
    fn an_app_reaches_what_it_says_it_does() {
        let trevor = server("trevor", "wss://voice.example");
        assert!(!Reach::of(None).reaches(&trevor));
        assert!(Reach::of(Some(vec!["*".into()])).reaches(&trevor));
        let these = |hosts: &[&str]| Reach::of(Some(hosts.iter().map(|h| h.to_string()).collect()));
        assert!(these(&["wss://flux.example", "wss://voice.example:443/"]).reaches(&trevor));
        assert!(!these(&[
            "ws://voice.example",
            "wss://voice.example:8443",
            "wss://voice.example.evil.example"
        ])
        .reaches(&trevor));
        assert!(!these(&[]).reaches(&trevor));
    }
}
