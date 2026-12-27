//! Whether a screen share is live: its stream leaves the homelab once for every viewer, on the
//! same upload as voice and music, so while one is, lossless listeners get Opus. LiveKit knows:
//! a voice room's screen room (`<channel>:screen`) with someone publishing in it. The server asks
//! LiveKit's room service (`ListRooms`, with a token allowed only to list rooms) every few
//! seconds while music plays. Only the first voice server is asked, the one on this server's
//! upload: a share on another (crate::voice_servers) takes nothing from the music.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use livekit_api::access_token::{AccessToken, VideoGrants};
use serde_json::Value;

use crate::config::Config;

/// How often LiveKit is asked while music plays.
pub const EVERY: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(4);

pub struct Share {
    http: reqwest::Client,
    /// LiveKit's HTTP address (LIVEKIT_URL with http for ws), when it is set up.
    url: Option<String>,
    key: String,
    secret: String,
    live: AtomicBool,
    /// Whether a failed question was logged already.
    said: AtomicBool,
}

impl Share {
    pub fn new(http: reqwest::Client, config: &Config) -> Self {
        let url = (!config.livekit_api_key.is_empty() && !config.livekit_api_secret.is_empty())
            .then(|| http_url(config.livekit_api()))
            .flatten();
        Self {
            http,
            url,
            key: config.livekit_api_key.clone(),
            secret: config.livekit_api_secret.clone(),
            live: AtomicBool::new(false),
            said: AtomicBool::new(false),
        }
    }

    /// Whether a screen share is live, as last asked.
    pub fn live(&self) -> bool {
        self.live.load(Ordering::Relaxed)
    }

    /// Asks LiveKit again; true when the answer changed. One it can't get leaves things as they were.
    pub async fn refresh(&self) -> bool {
        let Some(live) = self.ask().await else { return false };
        self.live.swap(live, Ordering::Relaxed) != live
    }

    async fn ask(&self) -> Option<bool> {
        let url = self.url.as_ref()?;
        let token = AccessToken::with_api_key(&self.key, &self.secret)
            .with_grants(VideoGrants { room_list: true, ..Default::default() })
            .to_jwt()
            .ok()?;
        let answer = self
            .http
            .post(format!("{url}/twirp/livekit.RoomService/ListRooms"))
            .bearer_auth(token)
            .json(&serde_json::json!({}))
            .timeout(TIMEOUT)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        let rooms: Value = match answer {
            Ok(answer) => answer.json().await.ok()?,
            Err(e) => {
                if !self.said.swap(true, Ordering::Relaxed) {
                    tracing::warn!("Asking LiveKit for live screen shares: {e}");
                }
                return None;
            }
        };
        self.said.store(false, Ordering::Relaxed);
        Some(sharing(&rooms))
    }
}

/// LIVEKIT_URL (what clients connect to) as the HTTP address of its API.
fn http_url(livekit_url: &str) -> Option<String> {
    let url = livekit_url.trim_end_matches('/');
    let rest = url.strip_prefix("wss://").map(|r| format!("https://{r}"));
    let rest = rest.or_else(|| url.strip_prefix("ws://").map(|r| format!("http://{r}")));
    rest.or_else(|| url.starts_with("http").then(|| url.to_string()))
}

/// Whether a `ListRooms` answer has a screen room with someone publishing (Twirp's JSON leaves out
/// zero counts).
pub fn sharing(rooms: &Value) -> bool {
    rooms["rooms"].as_array().is_some_and(|rooms| {
        rooms.iter().any(|room| {
            let screen = room["name"].as_str().is_some_and(|n| n.ends_with(":screen"));
            let publishers = room["num_publishers"].as_u64().or_else(|| room["numPublishers"].as_u64()).unwrap_or(0);
            screen && publishers > 0
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_share_is_a_screen_room_with_a_publisher() {
        assert!(!sharing(&json!({ "rooms": [{ "name": "c1", "num_publishers": 3 }, { "name": "c1:screen" }] })));
        assert!(sharing(&json!({ "rooms": [{ "name": "c1:screen", "num_publishers": 1 }] })));
        assert!(sharing(&json!({ "rooms": [{ "name": "c1:screen", "numPublishers": 1 }] })));
        assert!(!sharing(&json!({})));
    }

    #[test]
    fn the_api_is_where_clients_connect() {
        assert_eq!(http_url("wss://flux.athion.me/livekit/").as_deref(), Some("https://flux.athion.me/livekit"));
        assert_eq!(http_url("ws://192.168.0.93:7880").as_deref(), Some("http://192.168.0.93:7880"));
        assert_eq!(http_url("nonsense"), None);
    }
}
