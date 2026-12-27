pub mod account_codes;
pub mod accounts;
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
pub mod live_copy;
pub mod membership;
pub mod models;
pub mod music;
pub mod notification_settings;
pub mod peers;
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
pub mod voice_access;
pub mod voice_moderation;
pub mod voice_servers;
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
    /// Outbound HTTP: Jellyfin, athion-books and MusicBrainz.
    pub http: reqwest::Client,
    /// Link embeds and their media proxy.
    pub embeds: Arc<embeds::Unfurler>,
    /// Room music: queues, timelines, the library, YouTube and the audio streams.
    pub music: music::Music,
    /// GIFs: the provider, its look-ups and its media (crate::gifs).
    pub gifs: Arc<gifs::Gifs>,
    /// Message searches in progress, at most [`SEARCHES_AT_ONCE`]; the rest wait their turn.
    pub search_slots: Semaphore,
    /// Grants for DM key changes from fresh confirmations with the password, not yet used.
    pub reauth: reauth::Grants,
    /// When each user's DM key change was last announced (routes::keys).
    pub key_announcements: routes::keys::Announcements,
    /// How often each user has lately done what is limited (crate::limits).
    pub limits: limits::Limits,
    /// The nonces of the last two minutes' sends, with the message each stored (crate::sending).
    pub sent_nonces: sending::Nonces,
    /// Notifications to the iPhone app through Apple's push service (crate::push).
    pub push: push::Push,
    /// Who may be in the calls' LiveKit rooms (crate::voice_access).
    pub voice_access: voice_access::VoiceAccess,
    /// The other Flux servers, and which one is main (crate::peers).
    pub peers: peers::Peers,
    /// How the others' live copies stand (crate::live_copy).
    pub copies: live_copy::Copies,
    /// The voice servers calls can be on, and where each call is (crate::voice_servers).
    pub voice_servers: Arc<voice_servers::VoiceServers>,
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
        let voice_timing = config.voice_timing;
        let voice_servers = Arc::new(voice_servers::VoiceServers::new(
            config.first_voice_server(),
            config.voice_servers.clone(),
        ));
        Ok(Self {
            peers: peers::Peers::new(config.peers.clone(), config.main_server.clone()),
            copies: live_copy::Copies::default(),
            music: music::Music::new(http.clone(), db.clone(), &config),
            db,
            gateway: Arc::new(GatewayState::new(config.e2ee)),
            push: push::Push::new(config.apns.as_ref()),
            config,
            embeds,
            gifs,
            http,
            search_slots: Semaphore::new(SEARCHES_AT_ONCE),
            reauth: reauth::Grants::default(),
            key_announcements: routes::keys::Announcements::default(),
            limits: limits::Limits::default(),
            sent_nonces: sending::Nonces::default(),
            voice_access: voice_access::VoiceAccess::new(voice_timing),
            voice_servers,
        })
    }
}
