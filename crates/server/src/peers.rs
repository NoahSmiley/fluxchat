//! The other Flux servers, each in a home of its own, that run this community together
//! (docs/ARCHITECTURE.md, "Several servers"). Every one of them runs this same program and can do
//! every job. One is main (`MAIN_SERVER`): it alone signs people in and holds the chat, the rooms
//! and the permissions. The others do what main asks of them, keep a live copy of what it holds
//! (crate::live_copy), and answer clients only where main sent them (the music's audio and covers,
//! uploads): everything else is refused ([`only_main`]).
//!
//! Servers know each other by `PEERS`, each pair by a key of its own, which every request between
//! them carries (over https).

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::error::AppError;
use crate::voice_servers::is_id;
use crate::AppState;

/// The fewest characters a key may have.
const KEY_LENGTH: usize = 32;

/// Another Flux server. No `Debug`: it holds the key.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Peer {
    /// What it calls itself (its `SERVER_ID`). Never change one that is in use.
    pub id: String,
    /// What admins see.
    pub name: String,
    /// Its public address (its `PUBLIC_URL`), without a trailing slash.
    pub url: String,
    /// The key the two of them share, the same in both their lists.
    pub key: String,
}

/// `PEERS`: a JSON array of the other servers; this one's id is `own_id`. What is wrong with it is
/// said without quoting it, as it holds keys.
pub fn parse(json: &str, own_id: &str) -> Result<Vec<Peer>, String> {
    let mut peers: Vec<Peer> = serde_json::from_str(json).map_err(|e| {
        format!(
            "PEERS isn't a list of Flux servers (line {}, column {}): see .env.example",
            e.line(),
            e.column()
        )
    })?;
    let mut ids = vec![own_id.to_string()];
    let mut keys = Vec::new();
    for (n, peer) in peers.iter_mut().enumerate() {
        let n = n + 1;
        if !is_id(&peer.id) {
            return Err(format!("PEERS, server {n}: id must be 1-32 of a-z, 0-9 and -"));
        }
        if ids.contains(&peer.id) {
            return Err(format!("PEERS, server {n}: the id {} is taken", peer.id));
        }
        if peer.name.trim().is_empty() {
            return Err(format!("PEERS, {}: name is empty", peer.id));
        }
        if !is_private_way(&peer.url) {
            return Err(format!("PEERS, {}: url must be https://...", peer.id));
        }
        if peer.key.len() < KEY_LENGTH {
            return Err(format!("PEERS, {}: key must be at least {KEY_LENGTH} characters", peer.id));
        }
        if keys.contains(&peer.key) {
            return Err(format!("PEERS, {}: key is another server's too, and each pair needs its own", peer.id));
        }
        keys.push(peer.key.clone());
        peer.url = peer.url.trim_end_matches('/').to_string();
        ids.push(peer.id.clone());
    }
    Ok(peers)
}

/// Whether nobody on the way can read what goes to `url`: https, or this same machine.
fn is_private_way(url: &str) -> bool {
    let Ok(url) = url::Url::parse(url) else {
        return false;
    };
    match (url.scheme(), url.host()) {
        ("https", Some(_)) => true,
        ("http", Some(url::Host::Ipv4(ip))) => ip.is_loopback(),
        ("http", Some(url::Host::Ipv6(ip))) => ip.is_loopback(),
        ("http", Some(url::Host::Domain(name))) => name == "localhost",
        _ => false,
    }
}

/// Why a server didn't do what it was asked.
#[derive(Debug)]
pub enum PeerError {
    /// It refused, in words for the person who asked.
    Refused(StatusCode, String),
    Unreachable(String),
}

impl std::error::Error for PeerError {}

impl std::fmt::Display for PeerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(status, why) => write!(f, "{status}: {why}"),
            Self::Unreachable(why) => f.write_str(why),
        }
    }
}

impl Peer {
    /// Asks this server for `/api/peer/<path>`, waiting `within` for the whole answer.
    pub async fn call<T: DeserializeOwned>(
        &self,
        http: &reqwest::Client,
        path: &str,
        body: &impl Serialize,
        within: Duration,
    ) -> Result<T, PeerError> {
        // Without the address, which a log needn't repeat.
        let unreachable = |e: reqwest::Error| PeerError::Unreachable(e.without_url().to_string());
        let answer = http
            .post(format!("{}/api/peer/{path}", self.url))
            .bearer_auth(&self.key)
            .json(body)
            .timeout(within)
            .send()
            .await
            .map_err(unreachable)?;
        let status = answer.status();
        if status.is_success() {
            return answer.json().await.map_err(unreachable);
        }
        let said: Value = answer.json().await.unwrap_or_default();
        match said["error"].as_str() {
            // Its own words. A key or a role it doesn't accept is a set-up problem between the
            // servers, not something to tell the person who asked.
            Some(why) if !matches!(status, StatusCode::UNAUTHORIZED | StatusCode::MISDIRECTED_REQUEST) => {
                Err(PeerError::Refused(status, why.to_string()))
            }
            why => Err(PeerError::Unreachable(format!("{status}: {}", why.unwrap_or("no reason given")))),
        }
    }
}

/// The other servers, and which of them is main.
pub struct Peers {
    list: Vec<Peer>,
    /// None: this one is.
    main: Option<String>,
}

impl Peers {
    pub fn new(list: Vec<Peer>, main: Option<String>) -> Self {
        Self { list, main }
    }

    pub fn all(&self) -> &[Peer] {
        &self.list
    }

    pub fn get(&self, id: &str) -> Option<&Peer> {
        self.list.iter().find(|peer| peer.id == id)
    }

    /// The main server, when it isn't this one.
    pub fn main(&self) -> Option<&Peer> {
        self.get(self.main.as_deref()?)
    }

    /// Whose key a request carries.
    fn caller(&self, headers: &HeaderMap) -> Result<&Peer, AppError> {
        self.known_by_key(headers).ok_or_else(|| AppError::unauthorized("Not one of this server's peers"))
    }

    fn known_by_key(&self, headers: &HeaderMap) -> Option<&Peer> {
        let given = headers
            .get(header::AUTHORIZATION)?
            .to_str()
            .ok()?
            .strip_prefix("Bearer ")?;
        // Hashes, so the time comparing takes says nothing of the key.
        let given = Sha256::digest(given.as_bytes());
        self.list
            .iter()
            .find(|peer| Sha256::digest(peer.key.as_bytes()) == given)
    }
}

/// The main server asking this one for something.
pub struct FromMain(pub Peer);

impl FromRequestParts<Arc<AppState>> for FromMain {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &Arc<AppState>) -> Result<Self, AppError> {
        let caller = state.peers.caller(&parts.headers)?;
        match state.peers.main() {
            Some(main) if main.id == caller.id => Ok(Self(caller.clone())),
            _ => Err(AppError::new(
                StatusCode::MISDIRECTED_REQUEST,
                format!("{} isn't main to this server", caller.name),
            )),
        }
    }
}

/// Another server asking this one, which is main, for what its copy lacks (crate::live_copy).
pub struct FromCopy(pub Peer);

impl FromRequestParts<Arc<AppState>> for FromCopy {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &Arc<AppState>) -> Result<Self, AppError> {
        let caller = state.peers.caller(&parts.headers)?;
        match state.peers.main() {
            None => Ok(Self(caller.clone())),
            Some(_) => Err(AppError::new(StatusCode::MISDIRECTED_REQUEST, "This server isn't main")),
        }
    }
}

/// What a server that isn't main answers: main itself, and the clients main sends to it with an
/// address of its own: `/api/music/stream`, `/api/music/art`, and uploads, whose addresses can't be
/// guessed (routes::files).
const ANSWERED_BY_ANY: &[&str] = &["/api/peer/", "/api/music/stream/", "/api/music/art/", "/api/files/", "/api/profile-images/"];

/// Refuses everything else while another server is main: nothing may be written here that main
/// doesn't know of.
pub async fn only_main(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    match state.peers.main() {
        // The list of file servers takes a sign-in, which may write to the session: main's to answer.
        Some(main) if path == "/api/files/servers" || !ANSWERED_BY_ANY.iter().any(|allowed| path.starts_with(allowed)) => (
            StatusCode::MISDIRECTED_REQUEST,
            Json(json!({ "error": "Another server is main right now", "reason": "not-main", "main": main.url })),
        )
            .into_response(),
        _ => next.run(request).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "a-key-of-at-least-thirty-two-characters";

    fn list(id: &str, name: &str, url: &str, key: &str) -> String {
        json!([{ "id": id, "name": name, "url": url, "key": key }]).to_string()
    }

    #[test]
    fn a_list_is_read_and_what_is_wrong_is_said_without_the_key() {
        let peers = parse(&list("trevor", "Trevor's", "https://flux.example.com/", KEY), "noah").ok().unwrap();
        assert_eq!((peers[0].id.as_str(), peers[0].url.as_str()), ("trevor", "https://flux.example.com"));
        for (json, wrong) in [
            (list("noah", "N", "https://a.example", KEY), "the id noah is taken"),
            (list("Trevor", "T", "https://a.example", KEY), "id must be"),
            (list("trevor", " ", "https://a.example", KEY), "name is empty"),
            (list("trevor", "T", "http://a.example", KEY), "https://"),
            (list("trevor", "T", "https://a.example", "short-key"), "at least 32"),
            (format!(r#"[{{"id": "trevor", "keys": "{KEY}"}}]"#), "isn't a list of Flux servers"),
        ] {
            let said = parse(&json, "noah").err().unwrap();
            assert!(said.contains(wrong), "{said}");
            assert!(!said.contains(KEY) && !said.contains("short-key"), "{said}");
        }
        let peer = |id: &str| json!({ "id": id, "name": "T", "url": "https://a.example", "key": KEY });
        let said = parse(&json!([peer("trevor"), peer("third")]).to_string(), "noah").err().unwrap();
        assert!(said.contains("third: key is another server's too") && !said.contains(KEY), "{said}");
    }

    #[test]
    fn keys_go_over_https_or_stay_on_this_machine() {
        for url in ["https://flux.example.com", "http://127.0.0.1:3001", "http://localhost:3001", "http://[::1]:3001"] {
            assert!(is_private_way(url), "{url}");
        }
        for url in ["http://flux.example.com", "http://192.168.1.5:3001", "ftp://a.example", "nonsense"] {
            assert!(!is_private_way(url), "{url}");
        }
    }

    #[test]
    fn a_caller_is_known_by_its_key() {
        let peers = Peers::new(parse(&list("trevor", "T", "https://a.example", KEY), "noah").ok().unwrap(), None);
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, value.parse().unwrap());
            peers.known_by_key(&headers).map(|peer| peer.id.clone())
        };
        assert_eq!(with(&format!("Bearer {KEY}")).as_deref(), Some("trevor"));
        assert_eq!(with(&format!("Bearer {KEY}x")), None);
        assert_eq!(with("Bearer "), None);
        assert_eq!(with(KEY), None);
        assert!(peers.main().is_none());
    }
}
