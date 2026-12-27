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
    /// Where this server itself reaches LiveKit's API (RoomService, the music share): behind a
    /// proxy, the address inside (e.g. http://livekit:7880), since the public one (LIVEKIT_URL,
    /// handed to clients) may carry only the media and signalling paths. `LIVEKIT_API_URL`;
    /// empty means `livekit_url` (see [`Config::livekit_api`]).
    pub livekit_api_url: String,
    /// What the database and admins call that LiveKit among the voice servers
    /// (crate::voice_servers): `LIVEKIT_ID` and `LIVEKIT_NAME`.
    pub livekit_id: String,
    pub livekit_name: String,
    /// The voice servers besides it (`VOICE_SERVERS`).
    pub voice_servers: Vec<crate::voice_servers::VoiceServer>,
    pub upload_dir: String,
    pub max_upload_bytes: u64,
    pub room_cleanup_delay_secs: u64,
    /// Threads: how long one goes without a message before it is archived (crate::threads).
    /// Three days (`THREAD_ARCHIVE_AFTER_SECS`); tests and test stacks shorten it.
    pub thread_archive_after_secs: u64,
    /// The e2ee relay's waits (docs/E2EE.md). Fixed by the protocol; tests shorten them.
    pub e2ee: crate::e2ee::E2eeTiming,
    /// Bytes of events a gateway connection may have waiting before it is closed
    /// for not reading them (ws::gateway::outbox). Fixed; tests lower it.
    pub gateway_outbox_limit: usize,
    /// How long a send's nonce names the message it stored (crate::sending): two minutes. Fixed;
    /// tests shorten it.
    pub send_nonce_ttl: std::time::Duration,
    /// How often the gateway pings each connection (a WebSocket ping), and how long it waits to
    /// hear anything from one (any frame, a pong included) before closing it (ws::handler): 30
    /// and 75 seconds. Fixed; tests shorten them.
    pub gateway_ping_every: std::time::Duration,
    pub gateway_silence_limit: std::time::Duration,
    /// How long a call keeps the seat of a connection that dropped (ws::handler::voice): 15
    /// seconds. Fixed; tests shorten it.
    pub voice_grace: std::time::Duration,
    pub athion_url: String,
    /// What Athion knows this server by (its `IDE_APP_SECRET_FLUX`): Athion checks the Athion
    /// password (routes::auth::password) and redeems setup codes only for a request carrying it.
    /// Without it, neither works, so key changes can't be confirmed; signing in on Athion's page
    /// doesn't need it.
    pub athion_app_secret: Option<String>,
    /// How long a fresh confirmation with the Athion password allows a DM key change
    /// (crate::reauth). Fixed; tests shorten it.
    pub reauth_window: std::time::Duration,
    /// How long Athion's answer about an account's DM vault (its epoch, and whether it has one)
    /// is kept before Athion is asked again (routes::auth::password, `vault_status`): 30 seconds.
    /// Fixed; tests shorten it.
    pub vault_status_fresh: std::time::Duration,
    /// How often partners may hear a 0.6 upload's DM key change (routes::keys). Fixed; tests
    /// shorten it.
    pub key_announce_every: std::time::Duration,
    /// Most DM key shares one person may send in one conversation per minute (routes::keys).
    pub dm_shares_per_minute: usize,
    /// Most DM key backup versions one person may write per minute (routes::keys). Approved key
    /// changes don't count, nor wait.
    pub dm_backup_writes_per_minute: usize,
    /// Most refused key backup writes one session may make per minute (routes::keys); then it is
    /// held off until the minute is over, unless it carries a live approval.
    pub dm_backup_refusals_per_minute: usize,
    /// Proxies besides one on this machine whose `X-Forwarded-For` names the client, for limits
    /// per address (crate::limits::client_address; TRUSTED_PROXIES, comma-separated addresses).
    pub trusted_proxies: Vec<std::net::IpAddr>,
    /// Most sign-ins one address may start per minute (routes::auth::sso): every one asks Athion
    /// with this server's app secret, so a flood from anywhere would use up Flux's budget there.
    pub sign_in_starts_per_minute: usize,
    /// Most checks of the Athion password (confirmations of key changes, and the rest:
    /// routes::auth::password) one computer (a session that said which computer it is) may start
    /// per minute, or one session that never said (routes::auth::sso, approval_start_allowed).
    pub approval_starts_per_minute: usize,
    /// Most approvals all of a user's sessions that never said which computer they are (fresh
    /// sign-ins, old apps) may start per minute together.
    pub approval_starts_by_others_per_minute: usize,
    /// Most approvals one user may start per minute in all, to keep Athion's budget for
    /// everyone...
    pub approval_starts_per_user_per_minute: usize,
    /// ...except that each computer may start this many a minute whatever the others started, so
    /// no other session holds off the person's own computer (removing one, setting up, starting
    /// over).
    pub approval_starts_reserved_per_minute: usize,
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
    /// Screen streams' share of the home upload, in kbps (0: no limit). A stream goes out once to
    /// everyone in the call's screen room, so the desktop app holds each copy to this over their
    /// number (docs/STREAMING.md, "Upload").
    pub stream_upload_kbps: u32,
    /// The yt-dlp to run (`YT_DLP`); by default the one beside the binary or on PATH.
    pub yt_dlp: Option<String>,
    /// ffmpeg, for the copies of library tracks (`FFMPEG`; `ffmpeg` on PATH otherwise).
    pub ffmpeg: Option<String>,
    /// Apple's push service, for the iPhone app's notifications (crate::push). Off without it.
    pub apns: Option<ApnsConfig>,
    /// Browser origins allowed to make credentialed cross-origin requests:
    /// the desktop app's webviews by default. Native clients send no Origin
    /// header and the Vite dev server proxies the API, so neither needs one.
    pub cors_origins: Vec<String>,
    /// Exact addresses on private networks that link previews may reach
    /// anyway. Tests only (a local site); never read from the environment.
    pub link_preview_allow: Vec<std::net::SocketAddr>,
    /// The services link previews call for YouTube, X, GitHub and the rest.
    pub link_preview_endpoints: crate::embeds::Endpoints,
    /// GIFs: the provider and its key (`GIF_PROVIDER`, `GIF_API_KEY`, `GIF_CONTENT_FILTER`,
    /// `GIF_LOCALE`; crate::gifs).
    pub gifs: crate::gifs::GifConfig,
    /// Voice tokens' life and LiveKit sweeps' pace (crate::voice_access::Timing): the defaults,
    /// or a test deployment's `FLUX_TEST_VOICE_*`.
    pub voice_timing: crate::voice_access::Timing,
}

/// How the server reaches Apple's push service (crate::push): `APNS_KEY_PATH` (the .p8 key Apple
/// issues), `APNS_KEY_ID` and `APNS_TEAM_ID` turn it on.
#[derive(Clone, Debug)]
pub struct ApnsConfig {
    pub key_path: String,
    pub key_id: String,
    pub team_id: String,
    /// The app's bundle id (`APNS_TOPIC`, `me.athion.flux` by default).
    pub topic: String,
    /// Where to send instead of Apple's hosts (`APNS_ORIGIN`), for tests.
    pub origin: Option<String>,
}

pub const DEFAULT_APNS_TOPIC: &str = "me.athion.flux";

impl ApnsConfig {
    fn from_env() -> Option<Self> {
        Some(Self {
            key_path: non_empty("APNS_KEY_PATH")?,
            key_id: non_empty("APNS_KEY_ID")?,
            team_id: non_empty("APNS_TEAM_ID")?,
            topic: non_empty("APNS_TOPIC").unwrap_or_else(|| DEFAULT_APNS_TOPIC.into()),
            origin: non_empty("APNS_ORIGIN").map(|o| o.trim_end_matches('/').to_string()),
        })
    }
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
            livekit_api_url: String::new(),
            livekit_id: "main".into(),
            livekit_name: "Main".into(),
            voice_servers: Vec::new(),
            upload_dir: "./uploads".into(),
            max_upload_bytes: 1024 * 1024 * 1024,
            room_cleanup_delay_secs: 120,
            thread_archive_after_secs: 3 * 86_400,
            e2ee: Default::default(),
            gateway_outbox_limit: crate::ws::gateway::DEFAULT_OUTBOX_LIMIT,
            send_nonce_ttl: std::time::Duration::from_secs(120),
            gateway_ping_every: std::time::Duration::from_secs(30),
            gateway_silence_limit: std::time::Duration::from_secs(75),
            voice_grace: std::time::Duration::from_secs(15),
            athion_url: "https://www.athion.me".into(),
            athion_app_secret: None,
            reauth_window: std::time::Duration::from_secs(5 * 60),
            vault_status_fresh: std::time::Duration::from_secs(30),
            key_announce_every: std::time::Duration::from_secs(2),
            dm_shares_per_minute: 6,
            dm_backup_writes_per_minute: 30,
            dm_backup_refusals_per_minute: 20,
            trusted_proxies: Vec::new(),
            sign_in_starts_per_minute: 10,
            approval_starts_per_minute: 6,
            approval_starts_by_others_per_minute: 6,
            approval_starts_per_user_per_minute: 30,
            approval_starts_reserved_per_minute: 2,
            jellyfin_url: None,
            jellyfin_token: None,
            athion_books_url: None,
            musicbrainz_url: "https://musicbrainz.org".into(),
            music_upload_kbps: 10_000,
            stream_upload_kbps: 24_000,
            yt_dlp: None,
            ffmpeg: None,
            apns: None,
            cors_origins: DEFAULT_CORS_ORIGINS.iter().map(|o| o.to_string()).collect(),
            link_preview_allow: Vec::new(),
            link_preview_endpoints: crate::embeds::Endpoints::default(),
            gifs: crate::gifs::GifConfig::default(),
            voice_timing: crate::voice_access::Timing::default(),
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let defaults = Self::default();
        let port = parsed("PORT", defaults.port);
        let auth_secret = env::var("BETTER_AUTH_SECRET")
            .map_err(|_| "BETTER_AUTH_SECRET must be set".to_string())?;
        let voice_timing = crate::voice_access::Timing::from_env(
            crate::routes::auth::is_test_deployment(&auth_secret),
        );
        let livekit_id = non_empty("LIVEKIT_ID").unwrap_or(defaults.livekit_id);
        if !crate::voice_servers::is_id(&livekit_id) {
            return Err("LIVEKIT_ID must be 1-32 of a-z, 0-9 and -".into());
        }
        let voice_servers = match non_empty("VOICE_SERVERS") {
            Some(json) => crate::voice_servers::parse(&json, &livekit_id)?,
            None => defaults.voice_servers,
        };
        Ok(Self {
            host: string("HOST", defaults.host),
            port,
            public_url: non_empty("PUBLIC_URL").map_or_else(
                || format!("http://localhost:{port}"),
                |url| url.trim().trim_end_matches('/').to_string(),
            ),
            database_path: string("DATABASE_PATH", defaults.database_path),
            auth_secret,
            livekit_api_key: string("LIVEKIT_API_KEY", defaults.livekit_api_key),
            livekit_api_secret: string("LIVEKIT_API_SECRET", defaults.livekit_api_secret),
            livekit_url: string("LIVEKIT_URL", defaults.livekit_url),
            livekit_api_url: string("LIVEKIT_API_URL", defaults.livekit_api_url),
            livekit_id,
            livekit_name: non_empty("LIVEKIT_NAME").unwrap_or(defaults.livekit_name),
            voice_servers,
            upload_dir: string("UPLOAD_DIR", defaults.upload_dir),
            max_upload_bytes: parsed("MAX_UPLOAD_BYTES", defaults.max_upload_bytes),
            room_cleanup_delay_secs: parsed(
                "ROOM_CLEANUP_DELAY_SECS",
                defaults.room_cleanup_delay_secs,
            ),
            thread_archive_after_secs: parsed(
                "THREAD_ARCHIVE_AFTER_SECS",
                defaults.thread_archive_after_secs,
            ),
            e2ee: defaults.e2ee,
            gateway_outbox_limit: defaults.gateway_outbox_limit,
            send_nonce_ttl: defaults.send_nonce_ttl,
            gateway_ping_every: defaults.gateway_ping_every,
            gateway_silence_limit: defaults.gateway_silence_limit,
            voice_grace: defaults.voice_grace,
            athion_url: string("ATHION_URL", defaults.athion_url),
            athion_app_secret: non_empty("ATHION_APP_SECRET"),
            reauth_window: defaults.reauth_window,
            vault_status_fresh: defaults.vault_status_fresh,
            key_announce_every: defaults.key_announce_every,
            dm_shares_per_minute: defaults.dm_shares_per_minute,
            dm_backup_writes_per_minute: defaults.dm_backup_writes_per_minute,
            dm_backup_refusals_per_minute: defaults.dm_backup_refusals_per_minute,
            trusted_proxies: non_empty("TRUSTED_PROXIES")
                .map(|list| list.split(',').filter_map(|a| a.trim().parse().ok()).collect())
                .unwrap_or_default(),
            sign_in_starts_per_minute: defaults.sign_in_starts_per_minute,
            approval_starts_per_minute: defaults.approval_starts_per_minute,
            approval_starts_by_others_per_minute: defaults.approval_starts_by_others_per_minute,
            approval_starts_per_user_per_minute: defaults.approval_starts_per_user_per_minute,
            approval_starts_reserved_per_minute: defaults.approval_starts_reserved_per_minute,
            jellyfin_url: non_empty("JELLYFIN_URL"),
            jellyfin_token: non_empty("JELLYFIN_TOKEN"),
            athion_books_url: non_empty("ATHION_BOOKS_URL"),
            musicbrainz_url: string("MUSICBRAINZ_URL", defaults.musicbrainz_url),
            music_upload_kbps: parsed("MUSIC_UPLOAD_KBPS", defaults.music_upload_kbps),
            stream_upload_kbps: parsed("STREAM_UPLOAD_KBPS", defaults.stream_upload_kbps),
            yt_dlp: non_empty("YT_DLP"),
            ffmpeg: non_empty("FFMPEG"),
            apns: ApnsConfig::from_env(),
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
            gifs: crate::gifs::GifConfig::from_env(),
            voice_timing,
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

impl Config {
    /// The address this server calls LiveKit's API at: `livekit_api_url`, or `livekit_url` when
    /// that is empty.
    pub fn livekit_api(&self) -> &str {
        if self.livekit_api_url.trim().is_empty() {
            &self.livekit_url
        } else {
            &self.livekit_api_url
        }
    }

    /// The LiveKit next to this server, as the first of the voice servers.
    pub fn first_voice_server(&self) -> crate::voice_servers::VoiceServer {
        crate::voice_servers::VoiceServer {
            id: self.livekit_id.clone(),
            name: self.livekit_name.clone(),
            url: self.livekit_url.clone(),
            api_url: self.livekit_api_url.clone(),
            api_key: self.livekit_api_key.clone(),
            api_secret: self.livekit_api_secret.clone(),
            stream_upload_kbps: self.stream_upload_kbps,
        }
    }
}
