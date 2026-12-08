//! The media proxy. Images in embeds are fetched by the server, checked to be
//! images by their bytes (not their headers), measured, and kept on disk, so
//! clients load them from Flux instead of from every site, and lay them out at
//! their real size before they arrive. Viewers get them scaled to the size
//! they are shown (`resize`), each width made once and kept beside the
//! original. Videos are registered and streamed through on request, with range
//! requests passed along.
//!
//! Only addresses the unfurler itself found get an id, so the proxy can't be
//! used to fetch arbitrary URLs.

use futures::future::{BoxFuture, FutureExt, Shared};
use reqwest::header::HeaderMap;
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;

use super::fetch::{read_capped, read_prefix, Fetcher, Request};
use super::model::Media;
use super::resize::{self, Output};

/// Largest image kept (animated GIFs are the big ones).
pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// Images are fetched again after this long.
const IMAGE_TTL: chrono::TimeDelta = chrono::TimeDelta::days(7);
/// Enough of an MP4 to find its track header when the file is laid out for streaming.
const VIDEO_PROBE_BYTES: usize = 256 * 1024;
/// Scaled copies made at once. A decode can take a few hundred megabytes.
const SCALERS: usize = 2;

/// A scaled copy being made: its file, or `None` if it couldn't be.
type Scaling = Shared<BoxFuture<'static, Option<PathBuf>>>;

/// GIF media (crate::gifs): any image or video, registered from its provider's answer without
/// being fetched, and streamed through from the address as given on request, never kept.
pub const STREAM: &str = "stream";

#[derive(sqlx::FromRow)]
pub struct MediaRow {
    pub id: String,
    pub url: String,
    pub kind: String,
    pub content_type: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub fetched_at: String,
}

impl MediaRow {
    fn media(&self) -> Media {
        Media {
            id: self.id.clone(),
            url: self.url.clone(),
            width: self.width.and_then(|w| u32::try_from(w).ok()),
            height: self.height.and_then(|h| u32::try_from(h).ok()),
            content_type: self.content_type.clone(),
            poster: None,
        }
    }

    fn is_fresh(&self) -> bool {
        chrono::DateTime::parse_from_rfc3339(&self.fetched_at)
            .is_ok_and(|at| chrono::Utc::now().signed_duration_since(at) < IMAGE_TTL)
    }
}

/// Copies of images scaled to the width they are shown at (`resize`), each made once, on its
/// first request, and kept on disk: for the media proxy's images and for photo attachments
/// (`routes::files`). Decodes run off the async threads, at most SCALERS at once whoever asks.
#[derive(Clone)]
pub struct Scaler {
    /// Copies being made, so viewers asking at once share one decode.
    scaling: Arc<Mutex<HashMap<PathBuf, Scaling>>>,
    scalers: Arc<Semaphore>,
}

impl Default for Scaler {
    fn default() -> Self {
        Self {
            scaling: Arc::default(),
            scalers: Arc::new(Semaphore::new(SCALERS)),
        }
    }
}

impl Scaler {
    /// The copy of `original` at `width` (one of `resize::WIDTHS`) at the path `scaled`: made
    /// on the first request, or the original when no copy can be made.
    pub async fn copy(&self, original: &Path, scaled: &Path, width: u32) -> PathBuf {
        if tokio::fs::try_exists(scaled).await.unwrap_or(false) {
            return scaled.to_path_buf();
        }
        let task = {
            let mut scaling = self.scaling.lock().unwrap_or_else(|e| e.into_inner());
            scaling
                .entry(scaled.to_path_buf())
                .or_insert_with(|| {
                    let task = make_scaled(
                        original.to_path_buf(),
                        scaled.to_path_buf(),
                        width,
                        self.scalers.clone(),
                        self.scaling.clone(),
                    )
                    .boxed()
                    .shared();
                    // Finish (and leave the map) even if every viewer goes away.
                    tokio::spawn(task.clone());
                    task
                })
                .clone()
        };
        task.await.unwrap_or_else(|| original.to_path_buf())
    }
}

pub struct MediaStore {
    db: SqlitePool,
    fetcher: Fetcher,
    dir: PathBuf,
    scaler: Scaler,
}

impl MediaStore {
    pub fn new(db: SqlitePool, fetcher: Fetcher, dir: PathBuf) -> Self {
        Self {
            db,
            fetcher,
            dir,
            scaler: Scaler::default(),
        }
    }

    /// The scaled copies' maker, which photo attachments share with the proxy.
    pub fn scaler(&self) -> &Scaler {
        &self.scaler
    }

    /// The original, as fetched.
    pub fn path(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    /// The copy served at `width` (one of `resize::WIDTHS`).
    fn scaled_path(&self, id: &str, width: u32) -> PathBuf {
        self.dir.join(format!("{id}.w{width}"))
    }

    /// The file to serve for image `row` at `width` (one of `resize::WIDTHS`):
    /// its scaled copy, made on the first request, or the original when no
    /// copy can be made. `None` if the original is gone and can't be fetched
    /// again.
    pub async fn image_file(&self, row: &MediaRow, width: u32) -> Option<PathBuf> {
        let scaled = self.scaled_path(&row.id, width);
        if tokio::fs::try_exists(&scaled).await.unwrap_or(false) {
            return Some(scaled);
        }
        let original = self.path(&row.id);
        if !tokio::fs::try_exists(&original).await.unwrap_or(false) {
            self.refresh_image(row).await?;
        }
        Some(self.scaler.copy(&original, &scaled, width).await)
    }

    /// The medium whose `column` (`id` or `url`) is `value`.
    pub async fn row(&self, column: &str, value: &str) -> Option<MediaRow> {
        sqlx::query_as(&format!("SELECT * FROM embed_media WHERE {column} = ?"))
            .bind(value)
            .fetch_optional(&self.db)
            .await
            .ok()
            .flatten()
    }

    /// The image at `media.url`, proxied and measured; `None` if it can't be
    /// fetched or isn't an image Flux shows.
    pub async fn image(&self, media: &Media) -> Option<Media> {
        if !media.id.is_empty() {
            return Some(media.clone());
        }
        if let Some(row) = self.row("url", &media.url).await {
            if row.kind == "image" && row.is_fresh() && self.path(&row.id).exists() {
                return Some(row.media());
            }
        }
        let url = url::Url::parse(&media.url).ok()?;
        let fetched = self.fetcher.get(&url, &Request::media()).await?;
        if !fetched.response.status().is_success() {
            return None;
        }
        let bytes = read_capped(fetched.response, MAX_IMAGE_BYTES).await?;
        self.store_image(&media.url, &bytes).await
    }

    /// Keeps image bytes already fetched (a link straight to an image).
    pub async fn store_image(&self, url: &str, bytes: &[u8]) -> Option<Media> {
        let (content_type, width, height) = sniff_image(bytes)?;
        let (width, height) = resize::upright_size(bytes, width, height);
        let id = match self.row("url", url).await {
            Some(row) => row.id,
            None => uuid::Uuid::new_v4().simple().to_string(),
        };
        tokio::fs::create_dir_all(&self.dir).await.ok()?;
        // Write then rename, so a reader never sees half a file.
        let partial = self.dir.join(format!("{id}.part"));
        tokio::fs::write(&partial, bytes).await.ok()?;
        tokio::fs::rename(&partial, self.path(&id)).await.ok()?;
        // Copies of what was here before.
        for served in resize::WIDTHS {
            let _ = tokio::fs::remove_file(self.scaled_path(&id, served)).await;
        }
        self.upsert(&id, url, "image", content_type, Some(width), Some(height))
            .await?;
        Some(Media {
            id,
            url: url.to_string(),
            width: Some(width),
            height: Some(height),
            content_type: Some(content_type.to_string()),
            poster: None,
        })
    }

    /// Registers a video to be streamed through the proxy. Its size comes from
    /// the page, or from the file's own header when the page doesn't say.
    pub async fn video(&self, media: &Media, probe: Option<&[u8]>) -> Option<Media> {
        if !media.id.is_empty() {
            return Some(media.clone());
        }
        let mut media = media.clone();
        if media.width.is_none() || media.height.is_none() {
            let size = match probe {
                Some(bytes) => mp4_size(bytes),
                None => self.probe_video(&media.url).await,
            };
            if let Some((w, h)) = size {
                media.width = Some(w);
                media.height = Some(h);
            }
        }
        let content_type = media
            .content_type
            .clone()
            .filter(|t| t.starts_with("video/"))
            .unwrap_or_else(|| "video/mp4".into());
        let id = match self.row("url", &media.url).await {
            Some(row) => row.id,
            None => uuid::Uuid::new_v4().simple().to_string(),
        };
        self.upsert(
            &id,
            &media.url,
            "video",
            &content_type,
            media.width,
            media.height,
        )
        .await?;
        media.id = id;
        media.content_type = Some(content_type);
        Some(media)
    }

    async fn probe_video(&self, url: &str) -> Option<(u32, u32)> {
        let url = url::Url::parse(url).ok()?;
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::RANGE,
            format!("bytes=0-{}", VIDEO_PROBE_BYTES - 1).parse().ok()?,
        );
        let request = Request {
            accept: "video/*",
            timeout: Duration::from_secs(6),
            streaming: false,
            headers,
        };
        let fetched = self.fetcher.get(&url, &request).await?;
        if !fetched.response.status().is_success() {
            return None;
        }
        mp4_size(&read_prefix(fetched.response, VIDEO_PROBE_BYTES).await)
    }

    /// Registers GIF media (`STREAM`) without fetching them: (address, type, width, height).
    /// Returns each registered address's id; one that can't be recorded is left out.
    pub async fn register_streams(
        &self,
        media: &[(&str, &str, u32, u32)],
    ) -> HashMap<String, String> {
        let mut ids = HashMap::new();
        let Ok(mut tx) = self.db.begin().await else {
            return ids;
        };
        let now = chrono::Utc::now().to_rfc3339();
        for &(url, content_type, width, height) in media {
            let fresh = uuid::Uuid::new_v4().simple().to_string();
            let id: Option<String> = sqlx::query_scalar(
                "INSERT INTO embed_media (id, url, kind, content_type, width, height, fetched_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(url) DO UPDATE SET kind = excluded.kind, content_type = excluded.content_type,
                    width = excluded.width, height = excluded.height, fetched_at = excluded.fetched_at
                 RETURNING id",
            )
            .bind(&fresh)
            .bind(url)
            .bind(STREAM)
            .bind(content_type)
            .bind(width)
            .bind(height)
            .bind(&now)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| tracing::warn!("Registering GIF media: {e}"))
            .ok();
            if let Some(id) = id {
                ids.insert(url.to_string(), id);
            }
        }
        if let Err(e) = tx.commit().await {
            tracing::warn!("Registering GIF media: {e}");
            ids.clear();
        }
        ids
    }

    async fn upsert(
        &self,
        id: &str,
        url: &str,
        kind: &str,
        content_type: &str,
        width: Option<u32>,
        height: Option<u32>,
    ) -> Option<()> {
        sqlx::query(
            "INSERT INTO embed_media (id, url, kind, content_type, width, height, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(url) DO UPDATE SET kind = excluded.kind, content_type = excluded.content_type,
                width = excluded.width, height = excluded.height, fetched_at = excluded.fetched_at",
        )
        .bind(id)
        .bind(url)
        .bind(kind)
        .bind(content_type)
        .bind(width)
        .bind(height)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&self.db)
        .await
        .map_err(|e| tracing::warn!("Recording embed media {url}: {e}"))
        .ok()?;
        Some(())
    }

    /// Fetches a proxied image again (its file was swept or is stale).
    pub async fn refresh_image(&self, row: &MediaRow) -> Option<()> {
        let stale = Media::at(row.url.clone(), None, None);
        self.image(&stale).await.map(|_| ())
    }

    /// Deletes cached image files not written for `max_age`; they are fetched
    /// again if someone asks for them.
    pub async fn sweep(&self, max_age: Duration) -> usize {
        let Ok(mut entries) = tokio::fs::read_dir(&self.dir).await else {
            return 0;
        };
        let mut removed = 0;
        while let Ok(Some(entry)) = entries.next_entry().await {
            let old = entry
                .metadata()
                .await
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > max_age);
            if old && tokio::fs::remove_file(entry.path()).await.is_ok() {
                removed += 1;
            }
        }
        removed
    }
}

/// Makes the copy of `original` served at `width`, off the async threads and a
/// few at a time. When scaling doesn't help, the copy is the original itself,
/// linked, so the work isn't repeated.
async fn make_scaled(
    original: PathBuf,
    scaled: PathBuf,
    width: u32,
    scalers: Arc<Semaphore>,
    scaling: Arc<Mutex<HashMap<PathBuf, Scaling>>>,
) -> Option<PathBuf> {
    let made = async {
        let _permit = scalers.acquire_owned().await.ok()?;
        let (original, scaled) = (original.clone(), scaled.clone());
        tokio::task::spawn_blocking(move || write_scaled(&original, &scaled, width))
            .await
            .ok()?
    }
    .await;
    scaling
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&scaled);
    made
}

fn write_scaled(original: &Path, scaled: &Path, width: u32) -> Option<PathBuf> {
    let bytes = std::fs::read(original).ok()?;
    std::fs::create_dir_all(scaled.parent()?).ok()?;
    let name = scaled.file_name()?.to_str()?;
    let partial = scaled.with_file_name(format!("{name}.{}.part", uuid::Uuid::new_v4().simple()));
    let written = match resize::render(&bytes, width) {
        Output::Encoded(data) => std::fs::write(&partial, data),
        Output::Original => std::fs::hard_link(original, &partial)
            .or_else(|_| std::fs::copy(original, &partial).map(|_| ())),
    };
    if let Err(e) = written.and_then(|()| std::fs::rename(&partial, scaled)) {
        tracing::warn!("Writing {}: {e}", scaled.display());
        let _ = std::fs::remove_file(&partial);
        return None;
    }
    Some(scaled.to_path_buf())
}

/// The MIME type of an image Flux shows, from its first bytes. SVG is never
/// proxied: served from Flux's origin it could run script.
pub fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    use imagesize::{Compression, ImageType};
    Some(match imagesize::image_type(bytes).ok()? {
        ImageType::Png => "image/png",
        ImageType::Jpeg => "image/jpeg",
        ImageType::Gif => "image/gif",
        ImageType::Webp => "image/webp",
        ImageType::Bmp => "image/bmp",
        ImageType::Ico => "image/x-icon",
        ImageType::Heif(Compression::Av1) => "image/avif",
        _ => return None,
    })
}

/// The MIME type and pixel size of an image Flux shows, read from its bytes.
pub fn sniff_image(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    let mime = image_mime(bytes)?;
    let size = imagesize::blob_size(bytes).ok()?;
    let width = u32::try_from(size.width)
        .ok()
        .filter(|w| (1..=30_000).contains(w))?;
    let height = u32::try_from(size.height)
        .ok()
        .filter(|h| (1..=30_000).contains(h))?;
    Some((mime, width, height))
}

/// The display size of the first video track in an MP4 or QuickTime file, from
/// its `tkhd` box (only found when the header comes first, as in files made
/// for streaming).
pub fn mp4_size(bytes: &[u8]) -> Option<(u32, u32)> {
    fn boxes(data: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
        let mut at = 0;
        std::iter::from_fn(move || {
            let header = data.get(at..at + 8)?;
            let size = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
            let kind = &header[4..8];
            let (start, end) = match size {
                0 => (at + 8, data.len()),
                1 => {
                    let large = u64::from_be_bytes(data.get(at + 8..at + 16)?.try_into().ok()?);
                    (at + 16, at.checked_add(usize::try_from(large).ok()?)?)
                }
                n if n >= 8 => (at + 8, at + n),
                _ => return None,
            };
            let body = data.get(start..end.min(data.len()))?;
            at = end;
            Some((kind, body))
        })
    }
    fn find(data: &[u8], depth: usize) -> Option<(u32, u32)> {
        for (kind, body) in boxes(data) {
            match kind {
                b"moov" | b"trak" if depth < 3 => {
                    if let Some(size) = find(body, depth + 1) {
                        return Some(size);
                    }
                }
                b"tkhd" => {
                    let offset = if body.first() == Some(&1) { 88 } else { 76 };
                    let w =
                        u32::from_be_bytes(body.get(offset..offset + 4)?.try_into().ok()?) >> 16;
                    let h = u32::from_be_bytes(body.get(offset + 4..offset + 8)?.try_into().ok()?)
                        >> 16;
                    if w > 0 && h > 0 && w <= 16_384 && h <= 16_384 {
                        return Some((w, h));
                    }
                }
                _ => {}
            }
        }
        None
    }
    find(bytes, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A PNG signature and header for a `width` x `height` image (no pixels).
    pub fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&width.to_be_bytes());
        png.extend_from_slice(&height.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        png
    }

    #[test]
    fn sniffs_images_by_their_bytes() {
        assert_eq!(
            sniff_image(&png_header(640, 360)),
            Some(("image/png", 640, 360))
        );
        let gif = b"GIF89a\x40\x01\xf0\x00\x00\x00\x00;";
        assert_eq!(sniff_image(gif), Some(("image/gif", 320, 240)));
        assert_eq!(
            sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            None
        );
        assert_eq!(sniff_image(b"<html><body>not an image</body></html>"), None);
        assert_eq!(sniff_image(&[]), None);
    }

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn tkhd(width: u32, height: u32) -> Vec<u8> {
        let mut body = vec![0u8; 76];
        body.extend_from_slice(&(width << 16).to_be_bytes());
        body.extend_from_slice(&(height << 16).to_be_bytes());
        mp4_box(b"tkhd", &body)
    }

    #[test]
    fn reads_the_video_track_size_of_an_mp4() {
        let audio = mp4_box(b"trak", &tkhd(0, 0));
        let video = mp4_box(b"trak", &tkhd(1920, 1080));
        let moov = mp4_box(b"moov", &[audio, video].concat());
        let file = [mp4_box(b"ftyp", b"isom\0\0\x02\0"), moov].concat();
        assert_eq!(mp4_size(&file), Some((1920, 1080)));
        assert_eq!(mp4_size(&mp4_box(b"ftyp", b"isom")), None);
        assert_eq!(mp4_size(b"\0\0\0\x02junk"), None);
        assert_eq!(mp4_size(&[]), None);
    }
}
