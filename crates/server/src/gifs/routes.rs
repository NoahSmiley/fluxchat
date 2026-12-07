//! The GIF routes (signed-in members) and the media path's two sources.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

use super::{klipy, Gif, Gifs, Provider, ProviderError};
use crate::auth::AuthUser;
use crate::embeds::fetch::Request;
use crate::error::{AppError, AppResult};
use crate::AppState;

/// The longest search Flux sends.
const MAX_QUERY_CHARS: usize = 100;
/// Pages a picker may scroll to.
const MAX_PAGE: u32 = 50;
/// Favorites a person may keep.
const MAX_FAVORITES: i64 = 100;
/// The largest medium streamed through (KLIPY's medium MP4s are well under 1 MB).
const MAX_MEDIA_BYTES: u64 = 15 * 1024 * 1024;

fn off() -> AppError {
    AppError::not_found("GIFs aren't set up on this server")
}

fn unavailable(error: ProviderError) -> AppError {
    let message = match error {
        ProviderError::Refused => "GIFs aren't working: the server's key was refused",
        _ => "GIFs aren't available right now",
    };
    AppError::new(StatusCode::BAD_GATEWAY, message)
}

fn provider(state: &AppState) -> AppResult<&Provider> {
    state.gifs.provider().ok_or_else(off)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    /// The provider's name, which the picker shows ("Search KLIPY").
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<&'static str>,
    /// Where its share links start: a DM tells a GIF's link by it.
    #[serde(skip_serializing_if = "Option::is_none")]
    share_url: Option<&'static str>,
    /// For admins only, while GIFs are off: the server needs a KLIPY key.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    key_missing: bool,
}

/// GET /api/gifs: whether GIFs are on, and for admins whether a key is missing.
pub async fn status(State(state): State<Arc<AppState>>, user: AuthUser) -> AppResult<Json<Status>> {
    if let Some(provider) = state.gifs.provider() {
        return Ok(Json(Status {
            enabled: true,
            provider: Some(provider.name()),
            share_url: Some(provider.share_prefix()),
            key_missing: false,
        }));
    }
    let admin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id = ? AND role IN ('owner', 'admin'))",
    )
    .bind(&user.id)
    .fetch_one(&state.db)
    .await?;
    Ok(Json(Status {
        enabled: false,
        provider: None,
        share_url: None,
        key_missing: admin,
    }))
}

#[derive(Deserialize)]
pub struct PageQuery {
    page: Option<u32>,
    q: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifPage {
    gifs: Vec<Gif>,
    /// The page to ask for next, if there is one.
    next: Option<u32>,
}

fn page_number(query: &PageQuery) -> u32 {
    query.page.unwrap_or(1).clamp(1, MAX_PAGE)
}

async fn answer(
    state: &Arc<AppState>,
    user: &AuthUser,
    q: Option<&str>,
    page: u32,
) -> AppResult<Json<GifPage>> {
    provider(state)?;
    state.gifs.count(&user.id)?;
    let customer = state.gifs.customer_id(&user.id);
    let found = Gifs::page(&state.gifs, q, page, customer)
        .await
        .map_err(unavailable)?;
    let gifs = state.gifs.present(&state.embeds.media, &found.items).await;
    let next = (found.has_next && page < MAX_PAGE).then_some(page + 1);
    Ok(Json(GifPage { gifs, next }))
}

/// GET /api/gifs/trending?page=
pub async fn trending(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Query(query): Query<PageQuery>,
) -> AppResult<Json<GifPage>> {
    answer(&state, &user, None, page_number(&query)).await
}

/// GET /api/gifs/search?q=&page=: the search text, trimmed, at most 100 characters.
pub async fn search(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Query(query): Query<PageQuery>,
) -> AppResult<Json<GifPage>> {
    let q = query.q.as_deref().map(str::trim).unwrap_or_default();
    if q.is_empty() {
        return Err(AppError::bad_request("Type something to search for"));
    }
    if q.chars().count() > MAX_QUERY_CHARS {
        return Err(AppError::bad_request("Searches are at most 100 characters"));
    }
    answer(&state, &user, Some(q), page_number(&query)).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Favorites {
    /// Every favorite's id, newest first.
    ids: Vec<String>,
    /// Those the provider still has, looked up again, in the same order.
    gifs: Vec<Gif>,
}

#[derive(Deserialize)]
pub struct FavoriteRequest {
    id: String,
}

/// GET /api/me/gif-favorites: kept as the provider's ids only, looked up again to show them.
pub async fn list_favorites(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Favorites>> {
    let provider = provider(&state)?;
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT gif_id FROM gif_favorites WHERE user_id = ? AND provider = ? ORDER BY created_at DESC, gif_id",
    )
    .bind(&user.id)
    .bind(provider.kind())
    .fetch_all(&state.db)
    .await?;
    if ids.is_empty() {
        return Ok(Json(Favorites {
            ids,
            gifs: Vec::new(),
        }));
    }
    state.gifs.count(&user.id)?;
    let mut items = Vec::new();
    for chunk in ids.chunks(50) {
        items.extend(provider.items(chunk).await.map_err(unavailable)?);
    }
    // In the order they were added, not the provider's.
    items.sort_by_key(|item| ids.iter().position(|id| *id == item.id));
    let gifs = state.gifs.present(&state.embeds.media, &items).await;
    Ok(Json(Favorites { ids, gifs }))
}

/// POST /api/me/gif-favorites
pub async fn add_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<FavoriteRequest>,
) -> AppResult<StatusCode> {
    let provider = provider(&state)?;
    if !klipy::is_slug(&body.id) {
        return Err(AppError::bad_request("That isn't a GIF"));
    }
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM gif_favorites WHERE user_id = ? AND provider = ?")
            .bind(&user.id)
            .bind(provider.kind())
            .fetch_one(&state.db)
            .await?;
    if count >= MAX_FAVORITES {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "You can keep up to 100 favorite GIFs",
        ));
    }
    sqlx::query("INSERT OR IGNORE INTO gif_favorites (user_id, provider, gif_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(&user.id)
        .bind(provider.kind())
        .bind(&body.id)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/me/gif-favorites/{id}
pub async fn remove_favorite(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<StatusCode> {
    let provider = provider(&state)?;
    sqlx::query("DELETE FROM gif_favorites WHERE user_id = ? AND provider = ? AND gif_id = ?")
        .bind(&user.id)
        .bind(provider.kind())
        .bind(&id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct ShareRequest {
    id: String,
    /// The search that found it; empty from trending or favorites.
    #[serde(default)]
    q: String,
}

#[derive(Serialize)]
pub struct Shared {
    url: String,
}

/// POST /api/gifs/share, as a GIF is sent in a channel (never for a DM): tells the provider, and
/// puts the GIF's embed in the link-preview cache under its share link, so the message's embed is
/// there as it lands.
pub async fn share(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<ShareRequest>,
) -> AppResult<Json<Shared>> {
    let provider = provider(&state)?;
    if !klipy::is_slug(&body.id) {
        return Err(AppError::bad_request("That isn't a GIF"));
    }
    let q: String = body.q.trim().chars().take(MAX_QUERY_CHARS).collect();
    state.gifs.count(&user.id)?;
    let item = provider
        .items(std::slice::from_ref(&body.id))
        .await
        .map_err(unavailable)?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::not_found("That GIF is gone"))?;
    let embed = state
        .gifs
        .embed(&state.embeds.media, &item)
        .await
        .ok_or_else(|| AppError::new(StatusCode::BAD_GATEWAY, "GIFs aren't available right now"))?;
    let url = embed.url.clone();
    state.embeds.remember(&url, &embed).await;
    // Told in the background: the message needn't wait for it.
    let gifs = Arc::clone(&state.gifs);
    let customer = state.gifs.customer_id(&user.id);
    tokio::spawn(async move {
        if let Some(provider) = gifs.provider() {
            let _ = provider.share(&item.id, &customer, &q).await;
        }
    });
    Ok(Json(Shared { url }))
}

// ── The media path ──

/// A range a request asks for in `len` bytes: (first, last), inclusive.
fn range_of(headers: &HeaderMap, len: usize) -> Option<(usize, usize)> {
    let spec = headers
        .get(header::RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes=")?;
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let n: usize = suffix.parse().ok()?;
            (len.saturating_sub(n), len.checked_sub(1)?)
        }
        (s, "") => (s.parse().ok()?, len.checked_sub(1)?),
        (s, e) => (
            s.parse().ok()?,
            e.parse::<usize>().ok()?.min(len.checked_sub(1)?),
        ),
    };
    (start <= end && end < len).then_some((start, end))
}

fn finish(mut response: Response) -> Response {
    let headers = response.headers_mut();
    // The viewer's own cache may keep it; nothing between, and never the server.
    headers.insert(
        header::CACHE_CONTROL,
        "private, max-age=86400".parse().expect("header"),
    );
    crate::routes::files::harden(headers);
    response
}

/// A built-in medium (the fake provider's), with range requests answered.
pub(super) fn serve_bytes(
    bytes: &'static [u8],
    content_type: &str,
    headers: &HeaderMap,
) -> Response {
    let len = bytes.len();
    let response = match range_of(headers, len) {
        Some((start, end)) => (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, content_type.to_string()),
                (header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}")),
                (header::ACCEPT_RANGES, "bytes".to_string()),
            ],
            &bytes[start..=end],
        )
            .into_response(),
        None if headers.contains_key(header::RANGE) => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            [(header::CONTENT_RANGE, format!("bytes */{len}"))],
        )
            .into_response(),
        None => (
            [
                (header::CONTENT_TYPE, content_type.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
            ],
            bytes,
        )
            .into_response(),
    };
    finish(response)
}

/// A KLIPY medium, fetched for this request from its media host (public addresses only, every
/// redirect kept on KLIPY's media hosts), streamed through as the type KLIPY named, and cut off
/// past `MAX_MEDIA_BYTES`.
pub(super) async fn stream_remote(
    state: &AppState,
    klipy: &klipy::Klipy,
    url: &url::Url,
    content_type: &str,
    headers: &HeaderMap,
) -> AppResult<Response> {
    let mut forward = reqwest::header::HeaderMap::new();
    if let Some(range) = headers.get(header::RANGE).and_then(|r| r.to_str().ok()) {
        if let Ok(value) = range.parse() {
            forward.insert(reqwest::header::RANGE, value);
        }
    }
    let request = Request {
        accept: if content_type.starts_with("video/") {
            "video/*"
        } else {
            "image/*"
        },
        timeout: Duration::from_secs(20),
        streaming: true,
        headers: forward,
    };
    let unavailable = || AppError::new(StatusCode::BAD_GATEWAY, "Media unavailable");
    let fetched = state
        .embeds
        .fetcher()
        .get_within(url, &request, &|hop| klipy.allows(hop))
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
    // Too large, by what it says of itself.
    let whole = upstream
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit('/').next())
        .and_then(|total| total.parse::<u64>().ok())
        .or(upstream.content_length());
    if whole.is_some_and(|len| len > MAX_MEDIA_BYTES) {
        return Err(unavailable());
    }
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
    // And by what it turns out to be.
    let mut sent = 0u64;
    let body = upstream.bytes_stream().map(move |chunk| {
        let chunk = chunk.map_err(std::io::Error::other)?;
        sent += chunk.len() as u64;
        if sent > MAX_MEDIA_BYTES {
            return Err(std::io::Error::other("medium over the size limit"));
        }
        Ok(chunk)
    });
    let response = response
        .header(header::CONTENT_TYPE, content_type)
        .body(Body::from_stream(body))
        .map_err(|_| unavailable())?;
    Ok(finish(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_range(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, value.parse().unwrap());
        headers
    }

    #[test]
    fn reads_byte_ranges() {
        assert_eq!(range_of(&with_range("bytes=0-1"), 10), Some((0, 1)));
        assert_eq!(range_of(&with_range("bytes=4-"), 10), Some((4, 9)));
        assert_eq!(range_of(&with_range("bytes=-3"), 10), Some((7, 9)));
        assert_eq!(range_of(&with_range("bytes=2-50"), 10), Some((2, 9)));
        assert_eq!(range_of(&with_range("bytes=10-12"), 10), None);
        assert_eq!(range_of(&with_range("bytes=5-2"), 10), None);
        assert_eq!(range_of(&with_range("lines=1-2"), 10), None);
        assert_eq!(range_of(&HeaderMap::new(), 10), None);
    }
}
