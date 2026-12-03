pub mod auth;
pub mod config;
pub mod cors;
pub mod db;
pub mod error;
pub mod membership;
pub mod models;
pub mod rooms;
pub mod routes;
pub mod ws;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use config::Config;
use ws::gateway::GatewayState;

pub struct AppState {
    pub db: sqlx::SqlitePool,
    pub config: Config,
    pub gateway: Arc<GatewayState>,
    /// Outbound HTTP: Athion SSO, Spotify, YouTube audio and link previews.
    pub http: reqwest::Client,
    /// Spotify OAuth flows awaiting their callback: OAuth `state` nonce to
    /// `(user_id, code_verifier)`.
    pub spotify_auth_pending: RwLock<HashMap<String, (String, String)>>,
    /// Resolved YouTube audio stream URLs by video id, with when they were resolved.
    pub youtube_url_cache: RwLock<HashMap<String, (String, Instant)>>,
}

impl AppState {
    pub fn new(db: sqlx::SqlitePool, config: Config) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            db,
            config,
            gateway: Arc::new(GatewayState::new()),
            http,
            spotify_auth_pending: RwLock::default(),
            youtube_url_cache: RwLock::default(),
        })
    }
}
