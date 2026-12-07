pub mod auth;
pub mod config;
pub mod cors;
pub mod db;
pub mod e2ee;
pub mod embeds;
pub mod error;
pub mod membership;
pub mod models;
pub mod music;
pub mod profile_images;
pub mod rooms;
pub mod routes;
pub mod validation;
pub mod ws;

use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

/// How many message searches may run at once. A search for a single letter or a
/// very common word reads most of the full-text index (over a second at 500,000
/// messages) and holds one of the pool's five connections meanwhile; uncapped, five
/// of them stalled every other request, sign-ins and sends included.
pub const SEARCHES_AT_ONCE: usize = 2;

use config::Config;
use ws::gateway::GatewayState;

pub struct AppState {
    pub db: sqlx::SqlitePool,
    pub config: Config,
    pub gateway: Arc<GatewayState>,
    /// Outbound HTTP: Athion SSO, Jellyfin, athion-books and MusicBrainz.
    pub http: reqwest::Client,
    /// Link embeds and their media proxy.
    pub embeds: Arc<embeds::Unfurler>,
    /// Room music: queues, timelines, the library, YouTube and the audio streams.
    pub music: music::Music,
    /// Message searches in progress, at most [`SEARCHES_AT_ONCE`]; the rest wait their turn.
    pub search_slots: Semaphore,
}

impl AppState {
    pub fn new(db: sqlx::SqlitePool, config: Config) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        let embeds = Arc::new(embeds::Unfurler::new(
            db.clone(),
            std::path::Path::new(&config.upload_dir).join("embed-media"),
            config.link_preview_allow.clone(),
            config.link_preview_endpoints.clone(),
        ));
        Ok(Self {
            music: music::Music::new(http.clone(), db.clone(), &config),
            db,
            gateway: Arc::new(GatewayState::new(config.e2ee)),
            config,
            embeds,
            http,
            search_slots: Semaphore::new(SEARCHES_AT_ONCE),
        })
    }
}
