use std::env;
use std::str::FromStr;

#[derive(Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    /// The address clients reach the server at, without a trailing slash: avatar and header
    /// URLs are absolute on it (`PUBLIC_URL`; `http://localhost:<port>` when unset, for
    /// development).
    pub public_url: String,
    pub database_path: String,
    /// Only used to gate `/api/auth/test-signup`, which is enabled when the
    /// secret starts with "e2e-" or "test-".
    pub auth_secret: String,
    /// The self-hosted LiveKit server that carries voice and screen share.
    pub livekit_api_key: String,
    pub livekit_api_secret: String,
    pub livekit_url: String,
    pub upload_dir: String,
    pub max_upload_bytes: u64,
    pub room_cleanup_delay_secs: u64,
    /// The e2ee relay's waits (docs/E2EE.md). Fixed by the protocol; tests shorten them.
    pub e2ee: crate::e2ee::E2eeTiming,
    /// Bytes of events a gateway connection may have waiting before it is closed
    /// for not reading them (ws::gateway::outbox). Fixed; tests lower it.
    pub gateway_outbox_limit: usize,
    pub athion_url: String,
    /// The owner's music library: Jellyfin's address as the server reaches it, and the access
    /// token of the user Flux reads it as (a non-admin user whose access is the Music library).
    /// Without both, rooms play YouTube only.
    pub jellyfin_url: Option<String>,
    pub jellyfin_token: Option<String>,
    /// athion-books, where admins' requests for missing albums go (crate::music::requests).
    pub athion_books_url: Option<String>,
    /// MusicBrainz, which names a song's album for those requests. Tests point it elsewhere.
    pub musicbrainz_url: String,
    /// The room music's share of the home upload, in kbps: lossless while it fits, Opus past it.
    pub music_upload_kbps: u32,
    /// The yt-dlp to run (`YT_DLP`); by default the one beside the binary or on PATH.
    pub yt_dlp: Option<String>,
    /// Browser origins allowed to make credentialed cross-origin requests:
    /// the desktop app's webviews by default. Native clients send no Origin
    /// header and the Vite dev server proxies the API, so neither needs one.
    pub cors_origins: Vec<String>,
    /// Exact addresses on private networks that link previews may reach
    /// anyway. Tests only (a local site); never read from the environment.
    pub link_preview_allow: Vec<std::net::SocketAddr>,
    /// The services link previews call for YouTube, X, GitHub and the rest.
    pub link_preview_endpoints: crate::embeds::Endpoints,
}

/// The desktop app's webview origins (macOS/Linux, then Windows) and the dev server.
const DEFAULT_CORS_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
];

impl Default for Config {
    fn default() -> Self {
        Self {
            host: "0.0.0.0".into(),
            port: 3001,
            public_url: "http://localhost:3001".into(),
            database_path: "./flux.db".into(),
            auth_secret: String::new(),
            livekit_api_key: String::new(),
            livekit_api_secret: String::new(),
            livekit_url: "ws://localhost:7880".into(),
            upload_dir: "./uploads".into(),
            max_upload_bytes: 1024 * 1024 * 1024,
            room_cleanup_delay_secs: 120,
            e2ee: Default::default(),
            gateway_outbox_limit: crate::ws::gateway::DEFAULT_OUTBOX_LIMIT,
            athion_url: "https://www.athion.me".into(),
            jellyfin_url: None,
            jellyfin_token: None,
            athion_books_url: None,
            musicbrainz_url: "https://musicbrainz.org".into(),
            music_upload_kbps: 12_000,
            yt_dlp: None,
            cors_origins: DEFAULT_CORS_ORIGINS.iter().map(|o| o.to_string()).collect(),
            link_preview_allow: Vec::new(),
            link_preview_endpoints: crate::embeds::Endpoints::default(),
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let defaults = Self::default();
        let port = parsed("PORT", defaults.port);
        Ok(Self {
            host: string("HOST", defaults.host),
            port,
            public_url: non_empty("PUBLIC_URL").map_or_else(
                || format!("http://localhost:{port}"),
                |url| url.trim().trim_end_matches('/').to_string(),
            ),
            database_path: string("DATABASE_PATH", defaults.database_path),
            auth_secret: env::var("BETTER_AUTH_SECRET")
                .map_err(|_| "BETTER_AUTH_SECRET must be set".to_string())?,
            livekit_api_key: string("LIVEKIT_API_KEY", defaults.livekit_api_key),
            livekit_api_secret: string("LIVEKIT_API_SECRET", defaults.livekit_api_secret),
            livekit_url: string("LIVEKIT_URL", defaults.livekit_url),
            upload_dir: string("UPLOAD_DIR", defaults.upload_dir),
            max_upload_bytes: parsed("MAX_UPLOAD_BYTES", defaults.max_upload_bytes),
            room_cleanup_delay_secs: parsed(
                "ROOM_CLEANUP_DELAY_SECS",
                defaults.room_cleanup_delay_secs,
            ),
            e2ee: defaults.e2ee,
            gateway_outbox_limit: defaults.gateway_outbox_limit,
            athion_url: string("ATHION_URL", defaults.athion_url),
            jellyfin_url: non_empty("JELLYFIN_URL"),
            jellyfin_token: non_empty("JELLYFIN_TOKEN"),
            athion_books_url: non_empty("ATHION_BOOKS_URL"),
            musicbrainz_url: string("MUSICBRAINZ_URL", defaults.musicbrainz_url),
            music_upload_kbps: parsed("MUSIC_UPLOAD_KBPS", defaults.music_upload_kbps),
            yt_dlp: non_empty("YT_DLP"),
            cors_origins: match non_empty("CORS_ORIGINS") {
                // Extra origins (e.g. a hosted web client) on top of the defaults.
                Some(extra) => defaults
                    .cors_origins
                    .into_iter()
                    .chain(
                        extra
                            .split(',')
                            .map(|o| o.trim().trim_end_matches('/').to_string()),
                    )
                    .filter(|o| !o.is_empty())
                    .collect(),
                None => defaults.cors_origins,
            },
            link_preview_allow: Vec::new(),
            link_preview_endpoints: defaults.link_preview_endpoints,
        })
    }
}

fn string(name: &str, default: String) -> String {
    env::var(name).unwrap_or(default)
}

fn parsed<T: FromStr>(name: &str, default: T) -> T {
    env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn non_empty(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}
