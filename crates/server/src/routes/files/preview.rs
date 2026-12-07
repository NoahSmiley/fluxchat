use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::auth::AuthUser;
use crate::embeds::fetch::Request;
use crate::embeds::media::image_mime;
use crate::embeds::{resize, Embed};
use crate::error::{AppError, AppResult};
use crate::AppState;

#[derive(Deserialize)]
pub struct LinkPreviewQuery {
    url: Option<String>,
}

/// GET /api/link-preview?url=... The embed for one link, or `null` when it shows
/// nothing. Channel messages carry their embeds; DMs, which the server can't
/// read, ask here per link.
pub async fn link_preview(
    State(state): State<Arc<AppState>>,
    _user: AuthUser,
    Query(query): Query<LinkPreviewQuery>,
) -> AppResult<Json<Option<Embed>>> {
    let url = query
        .url
        .filter(|u| !u.is_empty())
        .ok_or_else(|| AppError::bad_request("Missing url parameter"))?;
    Ok(Json(state.embeds.unfurl(&url).await))
}

#[derive(Deserialize)]
pub struct EmbedMediaQuery {
    /// The width an image is shown at, in device pixels; rounded up to one the
    /// proxy serves (`embeds::resize::WIDTHS`). Ignored for videos.
    w: Option<u32>,
}

/// GET /api/embed-media/{id}?w=...: an embed's image (from the proxy's copy,
/// scaled to `w`) or video (streamed through, with range requests passed
/// along).
///
/// Unauthenticated, like `/api/files`: clients put these URLs straight into
/// `<img>` and `<video>`. Ids are random and only name media the unfurler found.
pub async fn embed_media(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(query): Query<EmbedMediaQuery>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let not_found = || AppError::not_found("Media not found");
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(not_found());
    }
    let media = &state.embeds.media;
    let row = media.row("id", &id).await.ok_or_else(not_found)?;

    if row.kind == "video" {
        return stream_video(&state, &row.url, row.content_type.as_deref(), &headers).await;
    }
    // GIFs: from their provider, on request (crate::gifs).
    if row.kind == crate::embeds::media::STREAM {
        return crate::gifs::serve_media(&state, &row, &headers).await;
    }

    let width = resize::served_width(query.w);
    let path = media.image_file(&row, width).await.ok_or_else(not_found)?;
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| not_found())?;
    // The type of what is served, read from its bytes: always an image.
    let mut head = Vec::with_capacity(512);
    (&mut file)
        .take(512)
        .read_to_end(&mut head)
        .await
        .map_err(|_| not_found())?;
    file.rewind().await.map_err(|_| not_found())?;
    let content_type = image_mime(&head).ok_or_else(not_found)?.to_string();
    let mut response = (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=86400".to_string()),
        ],
        Body::from_stream(ReaderStream::with_capacity(file, super::READ_CHUNK)),
    )
        .into_response();
    harden(response.headers_mut());
    Ok(response)
}

async fn stream_video(
    state: &AppState,
    url: &str,
    content_type: Option<&str>,
    headers: &HeaderMap,
) -> AppResult<Response> {
    let url = url::Url::parse(url).map_err(|_| AppError::not_found("Media not found"))?;
    let mut forward = reqwest::header::HeaderMap::new();
    if let Some(range) = headers.get(header::RANGE).and_then(|r| r.to_str().ok()) {
        if let Ok(value) = range.parse() {
            forward.insert(reqwest::header::RANGE, value);
        }
    }
    let request = Request {
        accept: "video/*",
        timeout: Duration::from_secs(20),
        streaming: true,
        headers: forward,
    };
    let unavailable = || AppError::new(StatusCode::BAD_GATEWAY, "Media unavailable");
    let fetched = state
        .embeds
        .fetcher()
        .get(&url, &request)
        .await
        .ok_or_else(unavailable)?;
    let upstream = fetched.response;
    let status = upstream.status();
    if !(status == StatusCode::OK
        || status == StatusCode::PARTIAL_CONTENT
        || status == StatusCode::RANGE_NOT_SATISFIABLE)
    {
        return Err(unavailable());
    }
    let upstream_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    // Only ever served as a video, whatever the far end says.
    let content_type = upstream_type
        .filter(|t| t.starts_with("video/"))
        .or(content_type.map(str::to_string))
        .filter(|t| t.starts_with("video/"))
        .unwrap_or_else(|| "video/mp4".into());

    let mut response = Response::builder().status(status);
    for name in [
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(value) = upstream.headers().get(&name) {
            response = response.header(name, value.clone());
        }
    }
    let mut response = response
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(|_| unavailable())?;
    harden(response.headers_mut());
    Ok(response)
}

/// Proxied media (and profile images) are never a document: no sniffing, no script, no framing.
pub(crate) fn harden(headers: &mut HeaderMap) {
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
}
