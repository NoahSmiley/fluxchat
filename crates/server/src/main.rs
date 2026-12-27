use axum::http::{HeaderName, HeaderValue};
use std::sync::Arc;
use tokio::net::TcpListener;
use tower_http::set_header::SetResponseHeaderLayer;

use flux_server::{account_codes, audit, config::Config, db, live_copy, music, polls, profile_images, routes, AppState};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "flux_server=info".into()),
        )
        .init();

    let config = Config::from_env()?;
    tokio::fs::create_dir_all(&config.upload_dir)
        .await
        .map_err(|e| format!("creating upload directory {}: {e}", config.upload_dir))?;
    let db = db::connect(&config.database_path)
        .await
        .map_err(|e| format!("opening database {}: {e}", config.database_path))?;
    // Everything about the community is main's to do (crate::peers). On any other server the database
    // is a copy of main's: nothing here may write to it but the copying (crate::live_copy).
    let is_main = config.main_server.is_none();
    live_copy::log::prepare(&db, is_main, is_main && !config.peers.is_empty())
        .await
        .map_err(|e| format!("readying the database for its copies: {e}"))?;
    if is_main {
        // Avatars and headers from before they were files, once (crate::profile_images).
        profile_images::migrate(&db, &config.upload_dir)
            .await
            .map_err(|e| format!("moving avatars and headers into files: {e}"))?;
    }
    tracing::info!("Database ready at {}", config.database_path);

    // `flux-server password-code <username>`: a code that sets that account's password, for
    // whoever runs the server (crate::account_codes). It works beside a running server.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        if !is_main {
            return Err("this server isn't main: run it on the one that is".into());
        }
        return command(&db, &args).await;
    }
    // While nobody can sign in, the way in for the owner is in the log.
    let first = if is_main { account_codes::first(&mut *db.acquire().await?).await? } else { None };
    if let Some((code, first)) = first {
        let what = match first {
            account_codes::First::Found => "Nobody has an account yet. To make the owner's, enter this code in Flux".to_string(),
            account_codes::First::Owner(name) => format!("Nobody has a password yet. To set {name}'s, enter this code in Flux"),
        };
        tracing::warn!("{what}: {} (once, for {} days, until this server next starts)", account_codes::grouped(&code.digits), account_codes::LIFE_DAYS);
    }

    // Image attachments from before their sizes were recorded get them, in the background.
    if is_main {
        let (db, upload_dir) = (db.clone(), config.upload_dir.clone());
        tokio::spawn(async move {
            match routes::files::fill_in_image_sizes(&db, &upload_dir).await {
                Ok(0) => {}
                Ok(filled) => tracing::info!("Recorded the size of {filled} image attachment(s)"),
                Err(e) => tracing::warn!("recording image attachment sizes: {e}"),
            }
        });
    }

    // Room cleanup timers live in memory, so rooms left over from the previous
    // run would never be cleaned up.
    let stale_rooms = if is_main {
        sqlx::query("DELETE FROM channels WHERE is_room = 1").execute(&db).await?.rows_affected()
    } else {
        0
    };
    if stale_rooms > 0 {
        tracing::info!("Removed {stale_rooms} stale room(s)");
    }

    // Audit log entries are kept for 90 days: swept now and every few hours.
    if is_main {
        audit::spawn_sweeper(db.clone());
        live_copy::log::spawn_pruner(db.clone());
    }

    let addr = format!("{}:{}", config.host, config.port);
    let cors = flux_server::cors::layer(&config.cors_origins);
    let state = Arc::new(AppState::new(db, config)?);
    if !state.peers.all().is_empty() {
        let peers: Vec<&str> = state.peers.all().iter().map(|p| p.id.as_str()).collect();
        let main = state.peers.main().map_or("this one", |main| main.id.as_str());
        tracing::info!("This server is {}, with {}; main is {main}", state.config.server_id, peers.join(", "));
    }
    // Which proxies' X-Forwarded-For names the client (besides one on this machine): the first
    // request that carries one logs its peer, to check this against (crate::limits).
    tracing::info!("TRUSTED_PROXIES: {:?}", state.config.trusted_proxies);

    // Which voice server each call is on: its people stay there across a restart.
    if is_main {
        state.voice_servers.restore(&state.db).await?;
    }
    let voice_servers: Vec<&str> = state.voice_servers.all().iter().map(|s| s.id.as_str()).collect();
    tracing::info!("Voice servers: {}", voice_servers.join(", "));

    // Room music: the queues and timelines that outlived the restart, then its background work.
    state.music.youtube.log_version().await;
    let rooms = if is_main { state.music.rooms.load().await? } else { 0 };
    if rooms > 0 {
        tracing::info!("Music in {rooms} room(s)");
    }
    if state.music.library.is_none() {
        tracing::info!("No JELLYFIN_URL and JELLYFIN_TOKEN: rooms play YouTube only");
    }
    music::start(state.clone());

    // Polls end on timers that live in memory: the open ones get theirs again.
    if is_main {
        match polls::resume(&state).await {
            Ok(0) => {}
            Ok(open) => tracing::info!("Timing {open} open poll(s)"),
            Err(e) => tracing::warn!("timing open polls: {e}"),
        }
    }

    // Embed images nobody has asked for in a month leave the disk; they are
    // fetched again if they are. Sessions that have ended go, and with them the
    // phones' push devices bound to them.
    let embeds = state.embeds.clone();
    let db = state.db.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
        loop {
            every.tick().await;
            let removed = embeds
                .media
                .sweep(std::time::Duration::from_secs(30 * 86_400))
                .await;
            if removed > 0 {
                tracing::info!("Removed {removed} cached embed image(s)");
            }
            if !is_main {
                continue;
            }
            match flux_server::auth::prune_expired_sessions(&db).await {
                Ok(0) => {}
                Ok(pruned) => tracing::info!("Removed {pruned} ended session(s)"),
                Err(e) => tracing::warn!("Removing ended sessions: {e}"),
            }
        }
    });
    if is_main {
        // Threads without a message for a while are archived (crate::threads).
        flux_server::threads::spawn_archiver(state.clone());
        // Whoever is in a call's LiveKit rooms without being in the call is taken out
        // (crate::voice_access). Only main knows who is in one: any other server would take
        // everyone out.
        flux_server::voice_access::spawn_sweeper(state.clone());
        if !state.peers.all().is_empty() {
            tokio::spawn(live_copy::files::fetch_back(state.clone()));
        }
    } else {
        // Main's database and uploads, copied as they change.
        tokio::spawn(live_copy::follow::follow(state.clone()));
    }
    let app = routes::build_router(state)
        .layer(cors)
        .layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("cross-origin-resource-policy"),
            HeaderValue::from_static("cross-origin"),
        ));

    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("binding {addr}: {e}"))?;
    tracing::info!("Flux server running on {addr}");
    // Each request's peer address, for the limits that count per address (crate::limits).
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()).await?;
    Ok(())
}

/// What this program does with arguments, instead of serving.
async fn command(db: &sqlx::SqlitePool, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    match args {
        [command, username] if command == "password-code" => {
            let (code, name) = account_codes::for_username(&mut *db.acquire().await?, username)
                .await?
                .ok_or_else(|| format!("nobody here is called {username}"))?;
            println!(
                "{name} can choose a new password with this code in Flux, once, for {} days: {}",
                account_codes::LIFE_DAYS,
                account_codes::grouped(&code.digits)
            );
            Ok(())
        }
        _ => Err("usage: flux-server [password-code <username>]".into()),
    }
}
