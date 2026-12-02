use std::env;
use std::str::FromStr;

#[derive(Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub database_path: String,
    /// Only used to gate `/api/auth/test-signup`, which is enabled when the
    /// secret starts with "e2e-" or "test-".
    pub auth_secret: String,
    pub livekit_api_key: String,
    pub livekit_api_secret: String,
    pub livekit_url: String,
    pub livekit_cloud_api_key: Option<String>,
    pub livekit_cloud_api_secret: Option<String>,
    pub livekit_cloud_url: Option<String>,
    pub upload_dir: String,
    pub max_upload_bytes: u64,
    pub room_cleanup_delay_secs: u64,
    pub athion_url: String,
    pub spotify_client_id: Option<String>,
    pub spotify_redirect_uri: String,
    /// Browser origins allowed to make credentialed cross-origin requests:
    /// the desktop app's webviews by default. Native clients send no Origin
    /// header and the Vite dev server proxies the API, so neither needs one.
    pub cors_origins: Vec<String>,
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
            database_path: "./flux.db".into(),
            auth_secret: String::new(),
            livekit_api_key: String::new(),
            livekit_api_secret: String::new(),
            livekit_url: "ws://localhost:7880".into(),
            livekit_cloud_api_key: None,
            livekit_cloud_api_secret: None,
            livekit_cloud_url: None,
            upload_dir: "./uploads".into(),
            max_upload_bytes: 1024 * 1024 * 1024,
            room_cleanup_delay_secs: 120,
            athion_url: "https://www.athion.me".into(),
            spotify_client_id: None,
            spotify_redirect_uri: "http://127.0.0.1:3001/api/spotify/callback".into(),
            cors_origins: DEFAULT_CORS_ORIGINS.iter().map(|o| o.to_string()).collect(),
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let defaults = Self::default();
        Ok(Self {
            host: string("HOST", defaults.host),
            port: parsed("PORT", defaults.port),
            database_path: string("DATABASE_PATH", defaults.database_path),
            auth_secret: env::var("BETTER_AUTH_SECRET")
                .map_err(|_| "BETTER_AUTH_SECRET must be set".to_string())?,
            livekit_api_key: string("LIVEKIT_API_KEY", defaults.livekit_api_key),
            livekit_api_secret: string("LIVEKIT_API_SECRET", defaults.livekit_api_secret),
            livekit_url: string("LIVEKIT_URL", defaults.livekit_url),
            livekit_cloud_api_key: non_empty("LIVEKIT_CLOUD_API_KEY"),
            livekit_cloud_api_secret: non_empty("LIVEKIT_CLOUD_API_SECRET"),
            livekit_cloud_url: non_empty("LIVEKIT_CLOUD_URL"),
            upload_dir: string("UPLOAD_DIR", defaults.upload_dir),
            max_upload_bytes: parsed("MAX_UPLOAD_BYTES", defaults.max_upload_bytes),
            room_cleanup_delay_secs: parsed(
                "ROOM_CLEANUP_DELAY_SECS",
                defaults.room_cleanup_delay_secs,
            ),
            athion_url: string("ATHION_URL", defaults.athion_url),
            spotify_client_id: non_empty("SPOTIFY_CLIENT_ID"),
            spotify_redirect_uri: string("SPOTIFY_REDIRECT_URI", defaults.spotify_redirect_uri),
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
        })
    }

    /// True when both cloud and self-hosted LiveKit are configured: voice goes
    /// through the cloud (for Krisp noise suppression) while screen share stays
    /// on the self-hosted server.
    pub fn is_hybrid_livekit(&self) -> bool {
        self.livekit_cloud_api_key.is_some()
            && self.livekit_cloud_api_secret.is_some()
            && self.livekit_cloud_url.is_some()
            && !self.livekit_api_key.is_empty()
            && !self.livekit_api_secret.is_empty()
    }

    /// `(api_key, api_secret, url)` for voice: the cloud server when fully
    /// configured, otherwise the self-hosted one.
    pub fn effective_livekit(&self) -> (&str, &str, &str) {
        match (
            &self.livekit_cloud_api_key,
            &self.livekit_cloud_api_secret,
            &self.livekit_cloud_url,
        ) {
            (Some(key), Some(secret), Some(url)) => (key, secret, url),
            _ => (
                &self.livekit_api_key,
                &self.livekit_api_secret,
                &self.livekit_url,
            ),
        }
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
