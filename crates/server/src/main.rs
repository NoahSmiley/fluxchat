use axum::http::{header, HeaderName, HeaderValue, Method};
use std::sync::Arc;
use tokio::net::TcpListener;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::set_header::SetResponseHeaderLayer;

use flux_server::{config::Config, db, routes, AppState};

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
    tracing::info!("Database ready at {}", config.database_path);

    // Room cleanup timers live in memory, so rooms left over from the previous
    // run would never be cleaned up.
    let stale_rooms = sqlx::query("DELETE FROM channels WHERE is_room = 1")
        .execute(&db)
        .await?
        .rows_affected();
    if stale_rooms > 0 {
        tracing::info!("Removed {stale_rooms} stale room(s)");
    }

    routes::youtube::log_yt_dlp_version().await;

    let addr = format!("{}:{}", config.host, config.port);
    let state = Arc::new(AppState::new(db, config)?);
    let app = routes::build_router(state)
        .layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::mirror_request())
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                    Method::OPTIONS,
                ])
                .allow_headers([header::CONTENT_TYPE, header::COOKIE, header::AUTHORIZATION])
                .allow_credentials(true),
        )
        .layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("cross-origin-resource-policy"),
            HeaderValue::from_static("cross-origin"),
        ));

    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("binding {addr}: {e}"))?;
    tracing::info!("Flux server running on {addr}");
    axum::serve(listener, app).await?;
    Ok(())
}
