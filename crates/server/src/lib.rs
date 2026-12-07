pub mod audit;
pub mod auth;
pub mod config;
pub mod cors;
pub mod db;
pub mod e2ee;
pub mod embeds;
pub mod error;
pub mod gifs;
pub mod limits;
pub mod membership;
pub mod models;
pub mod notification_settings;
pub mod polls;
pub mod profile_images;
pub mod push;
pub mod read_states;
pub mod reauth;
pub mod rooms;
pub mod routes;
pub mod sending;
pub mod threads;
pub mod validation;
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
use ws::gateway::GatewayState;

pub struct AppState {
    pub db: sqlx::SqlitePool,
    pub config: Config,
    pub gateway: Arc<GatewayState>,
    /// Outbound HTTP: Athion SSO, Spotify and YouTube audio.
    pub http: reqwest::Client,
    /// Link embeds and their media proxy.
    pub embeds: Arc<embeds::Unfurler>,
    /// GIFs: the provider, its look-ups and its media (crate::gifs).
    pub gifs: Arc<gifs::Gifs>,
    /// Spotify OAuth flows awaiting their callback: OAuth `state` nonce to
    /// `(user_id, code_verifier)`.
    pub spotify_auth_pending: RwLock<HashMap<String, (String, String)>>,
    /// Resolved YouTube audio stream URLs by video id, with when they were resolved.
    pub youtube_url_cache: RwLock<HashMap<String, (String, Instant)>>,
    /// Message searches in progress, at most [`SEARCHES_AT_ONCE`]; the rest wait their turn.
    pub search_slots: Semaphore,
    /// Fresh Athion approvals for DM key changes, not yet used.
    pub reauth: reauth::Grants,
    /// When each user's DM key change was last announced (routes::keys).
    pub key_announcements: routes::keys::Announcements,
    /// How often each user has lately done what is limited (crate::limits).
    pub limits: limits::Limits,
    /// The nonces of the last two minutes' sends, with the message each stored (crate::sending).
    pub sent_nonces: sending::Nonces,
    /// Notifications to the iPhone app through Apple's push service (crate::push).
    pub push: push::Push,
}

impl AppState {
    pub fn new(db: sqlx::SqlitePool, config: Config) -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        let gifs = Arc::new(gifs::Gifs::new(&config.gifs, &config.auth_secret)?);
        let embeds = Arc::new(embeds::Unfurler::new(
            db.clone(),
            std::path::Path::new(&config.upload_dir).join("embed-media"),
            config.link_preview_allow.clone(),
            config.link_preview_endpoints.clone(),
            gifs.clone(),
        ));
        Ok(Self {
            db,
            gateway: Arc::new(GatewayState::new(config.e2ee)),
            push: push::Push::new(config.apns.as_ref()),
            config,
            embeds,
            gifs,
            http,
            spotify_auth_pending: RwLock::default(),
            youtube_url_cache: RwLock::default(),
            search_slots: Semaphore::new(SEARCHES_AT_ONCE),
            reauth: reauth::Grants::default(),
            key_announcements: routes::keys::Announcements::default(),
            limits: limits::Limits::default(),
            sent_nonces: sending::Nonces::default(),
        })
    }
}
