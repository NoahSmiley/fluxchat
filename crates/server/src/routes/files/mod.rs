mod preview;
pub mod servers;

pub(crate) use preview::harden;
pub use preview::{embed_media, link_preview};

use axum::{
    body::Body,
    extract::{multipart::Field, Multipart, OriginalUri, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::auth::AuthUser;
use crate::embeds::{media::image_mime, resize};
use crate::error::{AppError, AppResult};
use crate::models::Attachment;
use crate::profile_images;
use crate::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResponse {
    id: String,
    filename: String,
    content_type: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
}

/// How much of a JPEG is read for its size. Its markers, EXIF (the orientation) among them,
/// come before the image data: a phone photo's are in its first few dozen kilobytes. The JPEG
/// decoder takes its whole input in at once, so it is handed this much rather than the file.
const JPEG_HEAD_BYTES: u64 = 128 * 1024;

/// The pixel size of the image `reader` reads, as it is shown: EXIF orientation applied, so a
/// phone's upright photo stored on its side reads as upright.
fn upright_size<R: std::io::BufRead + std::io::Seek>(
    reader: image::ImageReader<R>,
) -> image::ImageResult<(u32, u32)> {
    use image::{metadata::Orientation, ImageDecoder};
    let mut decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    let turned = matches!(
        decoder.orientation().unwrap_or(Orientation::NoTransforms),
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    );
    Ok(if turned {
        (height, width)
    } else {
        (width, height)
    })
}

/// The pixel size an image is shown at, from its header alone (`upright_size`). A JPEG is read
/// from its first JPEG_HEAD_BYTES, and whole only when its markers run on past them; other
/// formats' decoders read no more than their header anyway. None if it isn't an image the
/// server can read.
fn shown_size(path: &std::path::Path) -> Option<(u32, u32)> {
    use std::io::{Cursor, Read};
    let read = || -> image::ImageResult<(u32, u32)> {
        let mut file = std::fs::File::open(path)?;
        let mut head = vec![0; 3];
        if file.read_exact(&mut head).is_ok() && head == [0xFF, 0xD8, 0xFF] {
            (&mut file)
                .take(JPEG_HEAD_BYTES - 3)
                .read_to_end(&mut head)?;
            let reader =
                image::ImageReader::with_format(Cursor::new(&head), image::ImageFormat::Jpeg);
            if let Ok(size) = upright_size(reader) {
                return Ok(size);
            }
        }
        upright_size(image::ImageReader::open(path)?.with_guessed_format()?)
    };
    // Formats the decoder doesn't take (HEIF) still have a size in their header.
    read()
        .ok()
        .or_else(|| {
            imagesize::size(path)
                .ok()
                .and_then(|s| Some((u32::try_from(s.width).ok()?, u32::try_from(s.height).ok()?)))
        })
        .filter(|&(w, h)| w > 0 && h > 0)
}

/// Reads an image upload's size off the async runtime.
async fn image_size(path: &std::path::Path, content_type: &str) -> Option<(u32, u32)> {
    if !content_type.starts_with("image/") {
        return None;
    }
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || shown_size(&path))
        .await
        .ok()
        .flatten()
}

/// Images the fill measures together off the async threads and records in one transaction.
const FILL_BATCH: usize = 200;

/// Gives image attachments uploaded before sizes were recorded theirs. Runs at startup; an image
/// whose file can't be read is tried again at the next.
pub async fn fill_in_image_sizes(db: &sqlx::SqlitePool, upload_dir: &str) -> sqlx::Result<u64> {
    let missing: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, filename FROM attachments WHERE content_type LIKE 'image/%' AND width IS NULL",
    )
    .fetch_all(db)
    .await?;
    let mut filled = 0;
    for batch in missing.chunks(FILL_BATCH) {
        let files: Vec<(String, PathBuf)> = batch
            .iter()
            .map(|(id, filename)| (id.clone(), stored_path(upload_dir, id, filename)))
            .collect();
        let sizes = tokio::task::spawn_blocking(move || {
            files
                .into_iter()
                .filter_map(|(id, path)| Some((id, shown_size(&path)?)))
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        if sizes.is_empty() {
            continue;
        }
        let mut tx = db.begin().await?;
        for (id, (width, height)) in &sizes {
            sqlx::query("UPDATE attachments SET width = ?, height = ? WHERE id = ?")
                .bind(width)
                .bind(height)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        filled += sizes.len() as u64;
    }
    Ok(filled)
}

/// How much of a file each read takes when it is served. Every read is a trip
/// to Tokio's blocking pool; at ReaderStream's default of 4 KB a 50 MB file took
/// 12,800 of them.
const READ_CHUNK: usize = 256 * 1024;

/// Uploads are stored as `<id>.<ext>`, with the extension taken from the
/// original filename when it looks like one. (Forwards hard-link their copies here too.)
pub(crate) fn stored_path(upload_dir: &str, id: &str, filename: &str) -> PathBuf {
    let ext = filename
        .rsplit('.')
        .next()
        .filter(|ext| ext.len() <= 10 && ext.chars().all(char::is_alphanumeric))
        .unwrap_or("bin");
    PathBuf::from(upload_dir).join(format!("{id}.{ext}"))
}

/// Request body limit for uploads: the configured file size plus room for the
/// multipart framing around it.
pub fn upload_body_limit(max_upload_bytes: u64) -> usize {
    const MULTIPART_OVERHEAD: u64 = 64 * 1024;
    usize::try_from(max_upload_bytes.saturating_add(MULTIPART_OVERHEAD)).unwrap_or(usize::MAX)
}

/// POST /api/upload. The attachment is linked to a message when the message is sent.
pub async fn upload(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    mut multipart: Multipart,
) -> AppResult<Json<UploadResponse>> {
    let field = multipart
        .next_field()
        .await
        .ok()
        .flatten()
        .ok_or_else(|| AppError::bad_request("No file provided"))?;
    let filename = field.file_name().unwrap_or("file").to_string();
    let content_type = field
        .content_type()
        .unwrap_or("application/octet-stream")
        .to_string();

    let id = uuid::Uuid::new_v4().to_string();
    let path = stored_path(&state.config.upload_dir, &id, &filename);
    let size = match save_upload(field, &path, state.config.max_upload_bytes).await {
        Ok(size) => size,
        Err(e) => {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(e);
        }
    };

    let shown = image_size(&path, &content_type).await;
    let inserted = sqlx::query(
        "INSERT INTO attachments (id, message_id, uploader_id, filename, content_type, size, created_at, width, height)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&user.id)
    .bind(&filename)
    .bind(&content_type)
    .bind(i64::try_from(size)?)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(shown.map(|(w, _)| w))
    .bind(shown.map(|(_, h)| h))
    .execute(&state.db)
    .await;
    if let Err(e) = inserted {
        tracing::error!("Recording upload {id}: {e}");
        let _ = tokio::fs::remove_file(&path).await;
        return Err(AppError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to save attachment record",
        ));
    }

    Ok(Json(UploadResponse {
        id,
        filename,
        content_type,
        size,
        width: shown.map(|(w, _)| w),
        height: shown.map(|(_, h)| h),
    }))
}

/// Streams an upload to `path`, failing once it exceeds `max` bytes. Returns
/// the size written. The caller removes the file on error.
async fn save_upload(mut field: Field<'_>, path: &std::path::Path, max: u64) -> AppResult<u64> {
    let save_failed = |e: std::io::Error| {
        tracing::error!("Writing upload {}: {e}", path.display());
        AppError::new(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save file")
    };

    let mut file = tokio::fs::File::create(path).await.map_err(save_failed)?;
    let mut size = 0u64;
    while let Some(chunk) = field
        .chunk()
        .await
        .map_err(|_| AppError::bad_request("Failed to read file"))?
    {
        size += chunk.len() as u64;
        if size > max {
            return Err(AppError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("File too large. Max size: {} MB", max / (1024 * 1024)),
            ));
        }
        file.write_all(&chunk).await.map_err(save_failed)?;
    }
    file.flush().await.map_err(save_failed)?;
    Ok(size)
}

/// GET /api/profile-images/{name}: an avatar or profile header (crate::profile_images).
///
/// Unauthenticated, like the files below: clients put these URLs into `<img>` and CSS. A name is
/// its image's SHA-256, so what it serves never changes and may be cached for good.
pub async fn serve_profile_image(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> AppResult<Response> {
    let not_found = || AppError::not_found("Image not found");
    let content_type = profile_images::content_type(&name).ok_or_else(not_found)?;
    let file = tokio::fs::File::open(profile_images::dir(&state.config.upload_dir).join(&name))
        .await
        .map_err(|_| not_found())?;
    let mut response = (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        Body::from_stream(ReaderStream::with_capacity(file, READ_CHUNK)),
    )
        .into_response();
    preview::harden(response.headers_mut());
    Ok(response)
}

#[derive(Deserialize)]
pub struct FileQuery {
    /// For a photo, the width it is shown at in device pixels: it is served as a copy scaled
    /// to that width (rounded up to one in `embeds::resize::WIDTHS`), as the media proxy
    /// serves embed images. Without it, the file itself. Other files ignore it.
    w: Option<u32>,
}

/// Image types the scaler decodes. Others go out as uploaded, at any width.
fn scalable(content_type: &str) -> bool {
    matches!(
        content_type,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp"
    )
}

/// Where the copy of attachment `id` at `width` is kept: under `UPLOAD_DIR/scaled`, made on the
/// first request and kept with the uploads.
fn scaled_path(upload_dir: &str, id: &str, width: u32) -> PathBuf {
    PathBuf::from(upload_dir)
        .join("scaled")
        .join(format!("{id}.w{width}"))
}

/// GET /api/files/{id}/{filename}[?w=]
///
/// Unauthenticated: clients put these URLs straight into `<img>` and `<audio>`
/// elements, so access rests on attachment ids being unguessable.
///
/// With `w`, a photo comes as a copy scaled to that width (`FileQuery`): JPEG at quality 80, or
/// PNG for transparency and flat-colour graphics, never larger than the file itself; animated
/// images and anything already that small come as they are (`embeds::resize`).
///
/// Answers a `Range` of one span of bytes with just those bytes (206): players
/// built on AVFoundation (the iPhone app, and WebKit on a Mac) stream video only
/// from servers that do.
///
/// Sent on (302) to the server admins chose for this, when it holds the file (`servers::elsewhere`).
pub async fn serve_file(
    State(state): State<Arc<AppState>>,
    Path((id, _filename)): Path<(String, String)>,
    Query(query): Query<FileQuery>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> AppResult<Response> {
    let attachment: Attachment = sqlx::query_as("SELECT * FROM attachments WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let upload_dir = &state.config.upload_dir;
    let mut path = stored_path(upload_dir, &id, &attachment.filename);
    let there = match servers::elsewhere(&state, &headers, &id, &uri).await {
        None if !tokio::fs::try_exists(&path).await.unwrap_or(false) => servers::anywhere(&state, &id, &uri),
        there => there,
    };
    if let Some(there) = there {
        // For a minute only: that server may go away.
        let headers = [(header::LOCATION, there), (header::CACHE_CONTROL, "private, max-age=60".to_string())];
        return Ok((StatusCode::FOUND, headers).into_response());
    }

    let not_on_disk = || AppError::not_found("File not found on disk");
    let mut content_type = attachment.content_type.clone();
    if let Some(w) = query.w.filter(|_| scalable(&attachment.content_type)) {
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            return Err(not_on_disk());
        }
        let width = resize::served_width(Some(w));
        let scaled = scaled_path(upload_dir, &id, width);
        path = state
            .embeds
            .media
            .scaler()
            .copy(&path, &scaled, width)
            .await;
        // A copy may be of another type than the upload (a PNG photo becomes a JPEG).
        let mut head = Vec::with_capacity(64);
        if let Ok(file) = tokio::fs::File::open(&path).await {
            let _ = file.take(64).read_to_end(&mut head).await;
        }
        if let Some(mime) = image_mime(&head) {
            content_type = mime.to_string();
        }
    }
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| not_on_disk())?;
    let len = file.metadata().await?.len();

    let media = ["image/", "video/", "audio/"]
        .iter()
        .any(|prefix| attachment.content_type.starts_with(prefix));
    let disposition = if media {
        "inline".to_string()
    } else {
        format!("attachment; filename=\"{}\"", attachment.filename)
    };

    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| byte_range(value, len));
    let (status, content_range, body) = match range {
        None => (
            StatusCode::OK,
            None,
            Body::from_stream(ReaderStream::with_capacity(file, READ_CHUNK)),
        ),
        Some(Ok((start, end))) => {
            file.seek(SeekFrom::Start(start)).await?;
            let part = file.take(end - start + 1);
            (
                StatusCode::PARTIAL_CONTENT,
                Some(format!("bytes {start}-{end}/{len}")),
                Body::from_stream(ReaderStream::with_capacity(part, READ_CHUNK)),
            )
        }
        Some(Err(Unsatisfiable)) => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            Some(format!("bytes */{len}")),
            Body::empty(),
        ),
    };
    let sent = match range {
        None => len,
        Some(Ok((start, end))) => end - start + 1,
        Some(Err(Unsatisfiable)) => 0,
    };

    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::CACHE_CONTROL,
                "public, max-age=31536000, immutable".to_string(),
            ),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_LENGTH, sent.to_string()),
        ],
        body,
    )
        .into_response();
    if let Some(content_range) = content_range {
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            content_range.parse().expect("a Content-Range is ASCII"),
        );
    }
    Ok(response)
}

/// A range that starts past the end of the file.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
struct Unsatisfiable;

/// The bytes a `Range` header asks for, as `(first, last)` inclusive, in a file of
/// `len` bytes: `bytes=a-b`, `bytes=a-` or `bytes=-n` (the last n). None for what
/// is served whole instead (several ranges, other units, nonsense), which RFC 9110
/// allows a server to do with any range it would rather not answer.
fn byte_range(header: &str, len: u64) -> Option<Result<(u64, u64), Unsatisfiable>> {
    let spec = header.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let (first, last) = (first.trim(), last.trim());
    if first.is_empty() {
        // The last n bytes, or all of a shorter file.
        let n: u64 = last.parse().ok()?;
        if n == 0 || len == 0 {
            return Some(Err(Unsatisfiable));
        }
        return Some(Ok((len.saturating_sub(n), len - 1)));
    }
    let first: u64 = first.parse().ok()?;
    let last = if last.is_empty() {
        u64::MAX
    } else {
        let last: u64 = last.parse().ok()?;
        if last < first {
            return None;
        }
        last
    };
    if first >= len {
        return Some(Err(Unsatisfiable));
    }
    Some(Ok((first, last.min(len - 1))))
}

#[cfg(test)]
mod tests {
    use super::{byte_range, Unsatisfiable};

    #[test]
    fn ranges_a_player_asks_for() {
        assert_eq!(byte_range("bytes=0-1", 100), Some(Ok((0, 1))));
        assert_eq!(byte_range("bytes=10-", 100), Some(Ok((10, 99))));
        assert_eq!(byte_range("bytes=90-500", 100), Some(Ok((90, 99))));
        assert_eq!(byte_range("bytes=-10", 100), Some(Ok((90, 99))));
        assert_eq!(byte_range("bytes=-500", 100), Some(Ok((0, 99))));
        assert_eq!(byte_range(" bytes= 5 - 6 ", 100), Some(Ok((5, 6))));
    }

    #[test]
    fn ranges_past_the_end_cannot_be_met() {
        assert_eq!(byte_range("bytes=100-", 100), Some(Err(Unsatisfiable)));
        assert_eq!(byte_range("bytes=200-300", 100), Some(Err(Unsatisfiable)));
        assert_eq!(byte_range("bytes=-0", 100), Some(Err(Unsatisfiable)));
        assert_eq!(byte_range("bytes=0-", 0), Some(Err(Unsatisfiable)));
    }

    #[test]
    fn anything_else_is_served_whole() {
        assert_eq!(byte_range("bytes=0-1,5-6", 100), None);
        assert_eq!(byte_range("items=0-1", 100), None);
        assert_eq!(byte_range("bytes=5-1", 100), None);
        assert_eq!(byte_range("bytes=a-b", 100), None);
        assert_eq!(byte_range("bytes=-", 100), None);
    }
}
