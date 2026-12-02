//! YouTube search and audio for listening sessions, backed by yt-dlp.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::AppState;

/// Stream URLs from YouTube expire; re-resolve them after this long.
const STREAM_URL_TTL: Duration = Duration::from_secs(30 * 60);
const YT_DLP_TIMEOUT: Duration = Duration::from_secs(15);
const SEARCH_RESULTS: u8 = 5;

/// yt-dlp next to the server binary (or up to two directories above it, which
/// covers `target/debug`), else whichever is on PATH.
static YT_DLP: LazyLock<PathBuf> = LazyLock::new(|| {
    let beside_binary = std::env::current_exe().ok().and_then(|exe| {
        let dir = exe.parent()?.to_path_buf();
        dir.ancestors()
            .take(3)
            .flat_map(|d| [d.join("yt-dlp.exe"), d.join("yt-dlp")])
            .find(|candidate| candidate.exists())
    });
    beside_binary.unwrap_or_else(|| PathBuf::from("yt-dlp"))
});

/// Logs which yt-dlp the YouTube routes will use, or warns that they will fail.
pub async fn log_yt_dlp_version() {
    match tokio::process::Command::new(&*YT_DLP)
        .arg("--version")
        .output()
        .await
    {
        Ok(output) if output.status.success() => {
            tracing::info!(
                "yt-dlp found: {}",
                String::from_utf8_lossy(&output.stdout).trim()
            );
        }
        _ => tracing::warn!("yt-dlp not found; YouTube audio features will be unavailable"),
    }
}

enum YtDlpError {
    NotAvailable(std::io::Error),
    TimedOut,
}

impl std::fmt::Display for YtDlpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotAvailable(e) => write!(f, "yt-dlp not available: {e}"),
            Self::TimedOut => write!(f, "yt-dlp timed out after {}s", YT_DLP_TIMEOUT.as_secs()),
        }
    }
}

/// Runs yt-dlp with `options`, then `--` and `target`, so a target that starts
/// with "-" can't be taken for an option.
async fn yt_dlp(options: &[&str], target: &str) -> Result<std::process::Output, YtDlpError> {
    let output = tokio::process::Command::new(&*YT_DLP)
        .args(options)
        .arg("--")
        .arg(target)
        .output();
    match tokio::time::timeout(YT_DLP_TIMEOUT, output).await {
        Ok(result) => result.map_err(YtDlpError::NotAvailable),
        Err(_) => Err(YtDlpError::TimedOut),
    }
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    id: String,
    title: String,
    channel: String,
    thumbnail: String,
    duration_ms: i64,
}

impl Track {
    /// A track from one line of `yt-dlp --dump-json --flat-playlist` output.
    fn from_yt_dlp(line: &str) -> Option<Self> {
        let v: Value = serde_json::from_str(line).ok()?;
        let thumbnail = v["thumbnail"]
            .as_str()
            .or_else(|| v["thumbnails"].as_array()?.last()?.get("url")?.as_str());
        Some(Self {
            id: v["id"].as_str()?.to_string(),
            title: v["title"].as_str().unwrap_or("Unknown").to_string(),
            channel: v["channel"]
                .as_str()
                .or_else(|| v["uploader"].as_str())
                .unwrap_or("Unknown")
                .to_string(),
            thumbnail: thumbnail.unwrap_or_default().to_string(),
            duration_ms: v["duration"]
                .as_f64()
                .map_or(0, |seconds| (seconds * 1000.0) as i64),
        })
    }
}

/// GET /api/youtube/search?q=... Searches YouTube, or resolves a YouTube link.
pub async fn search(_user: AuthUser, Query(query): Query<SearchQuery>) -> AppResult<Json<Value>> {
    let Some(q) = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) else {
        return Ok(Json(json!({ "tracks": [] })));
    };
    let target = if q.contains("youtube.com/") || q.contains("youtu.be/") {
        q.to_string()
    } else {
        format!("ytsearch{SEARCH_RESULTS}:{q}")
    };

    tracing::info!("YouTube search: q=\"{q}\"");
    let output = yt_dlp(
        &["--dump-json", "--flat-playlist", "--no-warnings"],
        &target,
    )
    .await
    .map_err(|e| {
        tracing::error!("YouTube search for \"{q}\": {e}");
        match e {
            YtDlpError::TimedOut => {
                AppError::new(StatusCode::GATEWAY_TIMEOUT, "YouTube search timed out")
            }
            e => AppError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        tracing::error!("yt-dlp search failed ({}): {stderr}", output.status);
        let summary: String = stderr.chars().take(200).collect();
        return Err(AppError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("YouTube search failed: {summary}"),
        ));
    }

    let tracks: Vec<Track> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(Track::from_yt_dlp)
        .collect();
    tracing::info!("YouTube search: q=\"{q}\" results={}", tracks.len());
    Ok(Json(json!({ "tracks": tracks })))
}

/// The direct audio stream URL for a video, cached while it stays valid.
async fn stream_url(state: &AppState, video_id: &str) -> Result<String, String> {
    if let Some((url, resolved)) = state.youtube_url_cache.read().await.get(video_id) {
        if resolved.elapsed() < STREAM_URL_TTL {
            return Ok(url.clone());
        }
    }

    let watch_url = format!("https://www.youtube.com/watch?v={video_id}");
    let output = yt_dlp(
        &["-f", "bestaudio", "--get-url", "--no-warnings"],
        &watch_url,
    )
    .await
    .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "yt-dlp failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if url.is_empty() {
        return Err("yt-dlp returned empty URL".into());
    }

    let mut cache = state.youtube_url_cache.write().await;
    cache.retain(|_, (_, resolved)| resolved.elapsed() < STREAM_URL_TTL);
    cache.insert(video_id.to_string(), (url.clone(), Instant::now()));
    Ok(url)
}

#[derive(Deserialize)]
pub struct AudioQuery {
    token: Option<String>,
}

/// GET /api/youtube/audio/{videoId}
///
/// Proxies the audio stream, forwarding Range requests so clients can seek.
/// `<audio>` elements cannot send headers, so the session token may also come
/// from `?token=`.
pub async fn stream_audio(
    State(state): State<Arc<AppState>>,
    Path(video_id): Path<String>,
    Query(query): Query<AudioQuery>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let token = auth::session_token(&headers)
        .or(query.token.as_deref())
        .filter(|t| !t.is_empty());
    let authenticated = match token {
        Some(token) => match auth::authenticate(&state.db, token).await {
            Ok(_) => true,
            Err(AppError::Client(..)) => false,
            Err(e) => return Err(e),
        },
        None => false,
    };
    if !authenticated {
        return Ok((StatusCode::UNAUTHORIZED, "Authentication required").into_response());
    }

    let valid_id = video_id.len() <= 20
        && video_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid_id {
        return Ok((StatusCode::BAD_REQUEST, "Invalid video ID").into_response());
    }

    let audio_url = match stream_url(&state, &video_id).await {
        Ok(url) => url,
        Err(e) => {
            tracing::error!("Resolving audio for {video_id}: {e}");
            return Ok((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get audio stream",
            )
                .into_response());
        }
    };

    let mut request = state.http.get(&audio_url);
    if let Some(range) = headers.get(header::RANGE) {
        request = request.header(header::RANGE, range);
    }
    let upstream = match request.send().await {
        Ok(upstream) => upstream,
        Err(e) => {
            tracing::error!("Fetching audio for {video_id}: {e}");
            // The cached URL may have gone stale; resolve it afresh next time.
            state.youtube_url_cache.write().await.remove(&video_id);
            return Ok((StatusCode::BAD_GATEWAY, "Failed to fetch audio").into_response());
        }
    };

    let mut response_headers = HeaderMap::new();
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(value) = upstream.headers().get(&name) {
            response_headers.insert(name, value.clone());
        }
    }
    response_headers
        .entry(header::CONTENT_TYPE)
        .or_insert(HeaderValue::from_static("audio/webm"));

    let status = upstream.status();
    Ok((
        status,
        response_headers,
        Body::from_stream(upstream.bytes_stream()),
    )
        .into_response())
}
