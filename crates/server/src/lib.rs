pub mod auth;
pub mod config;
pub mod cors;
pub mod db;
pub mod e2ee;
pub mod embeds;
pub mod error;
pub mod membership;
pub mod models;
pub mod profile_images;
pub mod rooms;
pub mod routes;
pub mod ws;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{RwLock, Semaphore};

/// How many message searches may run at once. A search for a single letter or a
/// very common word reads most of the full-text index (over a second at 500,000
/// messages) and holds one of the pool's five connections meanwhile; uncapped, five
/// of them stalled every other request, sign-ins and sends included.
pub const SEARCHES_AT_ONCE: usize = 2;

use config::Config;
use e2ee::E2eeTiming;
use ws::gateway::GatewayState;

pub struct AppState {
    pub db: sqlx::SqlitePool,
    pub config: Config,
    pub gateway: Arc<GatewayState>,
    /// Outbound HTTP: Athion SSO, Spotify and YouTube audio.
    pub http: reqwest::Client,
    /// Link embeds and their media proxy.
    pub embeds: Arc<embeds::Unfurler>,
    /// Spotify OAuth flows awaiting their callback: OAuth `state` nonce to
    /// `(user_id, code_verifier)`.
    pub spotify_auth_pending: RwLock<HashMap<String, (String, String)>>,
    /// Resolved YouTube audio stream URLs by video id, with when they were resolved.
    pub youtube_url_cache: RwLock<HashMap<String, (String, Instant)>>,
    /// Message searches in progress, at most [`SEARCHES_AT_ONCE`]; the rest wait their turn.
    pub search_slots: Semaphore,
}

impl AppState {
    pub fn new(db: sqlx::SqlitePool, config: Config) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        let e2ee_timing = E2eeTiming {
            ready_deadline: Duration::from_millis(config.e2ee_ready_deadline_ms),
            repropose_after: Duration::from_millis(config.e2ee_repropose_ms),
        };
        let embeds = Arc::new(embeds::Unfurler::new(
            db.clone(),
            std::path::Path::new(&config.upload_dir).join("embed-media"),
            config.link_preview_allow.clone(),
            config.link_preview_endpoints.clone(),
        ));
        Ok(Self {
            db,
            config,
            embeds,
            gateway: Arc::new(GatewayState::with_e2ee_timing(e2ee_timing)),
            http,
            spotify_auth_pending: RwLock::default(),
            youtube_url_cache: RwLock::default(),
            search_slots: Semaphore::new(SEARCHES_AT_ONCE),
        })
    }
}
