//! Avatars and profile headers, kept as files. Clients upload them as data URLs in
//! `PATCH /api/users/me`, as every release so far does; the server keeps each image once, named
//! by its SHA-256, under `UPLOAD_DIR/profile-images`, stores the path that serves it in the
//! user's `image` or `banner_css`, and hands clients absolute URLs on the configured public
//! address (`PUBLIC_URL`): desktop 0.6.0 puts `image` straight into `<img src>`.
//!
//! They used to be stored inline, and every member list, session, DM list, emoji list (once per
//! emoji, with its uploader's avatar) and profile event carried them: tens of megabytes for a few
//! hundred members. [`migrate`] moves what an older database holds into files at startup.

use std::path::{Path, PathBuf};

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::{alphabet, Engine};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::embeds::media::image_mime;
use crate::error::{AppError, AppResult};

/// Where the images are served; the database keeps this path, and clients get it on
/// `PUBLIC_URL`.
pub const URL_PATH: &str = "/api/profile-images/";
/// The directory under `UPLOAD_DIR`.
const DIR: &str = "profile-images";
/// The longest data URL taken, as when the images were stored inline: about 3.7 MB of image.
pub const MAX_DATA_URL_LEN: usize = 5_000_000;
pub const UNSUPPORTED: &str = "Images must be PNG, JPEG, GIF or WebP";
/// Standard base64 (`+` and `/`), padded or not.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

/// A picture as a profile update asks for it.
#[derive(Debug, PartialEq)]
pub enum Picture {
    /// `null`: no picture.
    Clear,
    /// A data URL: a new image, to be stored.
    New { bytes: Vec<u8>, ext: &'static str },
    /// The URL or path of an image the server already keeps (a client sending back what it was
    /// given): its file name.
    Stored(String),
}

impl Picture {
    /// Reads one picture of a profile update. `too_large` is the error for a data URL over
    /// [`MAX_DATA_URL_LEN`].
    pub fn parse(value: Option<&str>, too_large: &'static str) -> Result<Self, &'static str> {
        let Some(value) = value else {
            return Ok(Self::Clear);
        };
        if let Some(name) = stored_name(value) {
            return Ok(Self::Stored(name.to_string()));
        }
        if value.len() > MAX_DATA_URL_LEN {
            return Err(too_large);
        }
        let (bytes, ext) = decode_data_url(value).ok_or(UNSUPPORTED)?;
        Ok(Self::New { bytes, ext })
    }

    /// The value for the user's row: the path of the stored image, or `None` to clear it.
    pub async fn store(self, upload_dir: &str) -> AppResult<Option<String>> {
        match self {
            Self::Clear => Ok(None),
            Self::New { bytes, ext } => Ok(Some(store(upload_dir, &bytes, ext).await?)),
            Self::Stored(name) => {
                if !tokio::fs::try_exists(dir(upload_dir).join(&name)).await? {
                    return Err(AppError::bad_request("Unknown image"));
                }
                Ok(Some(format!("{URL_PATH}{name}")))
            }
        }
    }
}

/// The image in a base64 data URL, with the extension its bytes call for, if it is one Flux
/// shows: PNG, JPEG, GIF or WebP, whatever type the URL claims.
pub fn decode_data_url(data_url: &str) -> Option<(Vec<u8>, &'static str)> {
    let (meta, data) = data_url.strip_prefix("data:")?.split_once(',')?;
    if !meta.ends_with(";base64") {
        return None;
    }
    let bytes = BASE64.decode(data).ok()?;
    let ext = match image_mime(&bytes)? {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return None,
    };
    Some((bytes, ext))
}

/// The file name in a profile image's URL or path, whatever host the URL names.
fn stored_name(value: &str) -> Option<&str> {
    let path = match value.find("://") {
        Some(scheme_end) => {
            let rest = &value[scheme_end + 3..];
            &rest[rest.find('/')?..]
        }
        None => value,
    };
    let name = path.strip_prefix(URL_PATH)?;
    content_type(name).map(|_| name)
}

/// The type a stored file is served as, from its name: a SHA-256 in lowercase hex and the
/// extension [`decode_data_url`] gave it. `None` for any other name.
pub fn content_type(name: &str) -> Option<&'static str> {
    let (hash, ext) = name.split_once('.')?;
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some(match ext {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

pub fn dir(upload_dir: &str) -> PathBuf {
    Path::new(upload_dir).join(DIR)
}

/// Keeps the image (once: the same bytes always get the same name) and returns its path.
async fn store(upload_dir: &str, bytes: &[u8], ext: &str) -> std::io::Result<String> {
    let name = format!("{:x}.{ext}", Sha256::digest(bytes));
    let dir = dir(upload_dir);
    let path = dir.join(&name);
    if !tokio::fs::try_exists(&path).await? {
        tokio::fs::create_dir_all(&dir).await?;
        // Written aside and renamed into place, so a file under its final name is always whole.
        let partial = dir.join(format!("{name}.{}.partial", uuid::Uuid::new_v4()));
        let written = match tokio::fs::write(&partial, bytes).await {
            Ok(()) => tokio::fs::rename(&partial, &path).await,
            Err(e) => Err(e),
        };
        if let Err(e) = written {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(e);
        }
    }
    Ok(format!("{URL_PATH}{name}"))
}

/// What clients get for a stored value: a stored image's path on `public_url`. Anything else
/// (none, or an old value the migration couldn't turn into a file) is passed on as it is.
pub fn public(public_url: &str, value: Option<String>) -> Option<String> {
    value.map(|value| {
        if value.starts_with(URL_PATH) {
            format!("{public_url}{value}")
        } else {
            value
        }
    })
}

/// Moves avatars and headers still held inline as data URLs into files, before the server
/// listens. One user at a time, so a database of large GIFs never sits in memory at once. Rows
/// holding paths (or anything else) are left alone, which makes it a no-op once done; a data URL
/// that isn't an image Flux shows stays as it is, with a warning.
pub async fn migrate(db: &SqlitePool, upload_dir: &str) -> Result<(), Box<dyn std::error::Error>> {
    let ids: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM "user" WHERE image LIKE 'data:%' OR banner_css LIKE 'data:%'"#,
    )
    .fetch_all(db)
    .await?;
    if ids.is_empty() {
        return Ok(());
    }

    let (mut moved, mut left) = (0, 0);
    for id in &ids {
        let pictures: Option<(Option<String>, Option<String>)> =
            sqlx::query_as(r#"SELECT image, banner_css FROM "user" WHERE id = ?"#)
                .bind(id)
                .fetch_optional(db)
                .await?;
        let Some((image, banner)) = pictures else {
            continue;
        };
        let mut paths = [None, None];
        for (path, value) in paths.iter_mut().zip([image, banner]) {
            let Some(data_url) = value.filter(|v| v.starts_with("data:")) else {
                continue;
            };
            match decode_data_url(&data_url) {
                Some((bytes, ext)) => {
                    *path = Some(store(upload_dir, &bytes, ext).await?);
                    moved += 1;
                }
                None => {
                    tracing::warn!(
                        "User {id}: a picture that isn't an image Flux shows stays inline"
                    );
                    left += 1;
                }
            }
        }
        let [image, banner] = paths;
        sqlx::query(
            r#"UPDATE "user" SET image = COALESCE(?, image), banner_css = COALESCE(?, banner_css)
               WHERE id = ?"#,
        )
        .bind(image)
        .bind(banner)
        .bind(id)
        .execute(db)
        .await?;
    }
    tracing::info!(
        "Moved {moved} avatar(s) and header(s) of {} user(s) out of the database into {}{}",
        ids.len(),
        dir(upload_dir).display(),
        if left > 0 {
            format!("; {left} left inline")
        } else {
            String::new()
        }
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PIXEL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

    #[test]
    fn takes_image_data_urls_by_their_bytes() {
        let Ok(Picture::New { bytes, ext }) = Picture::parse(Some(PIXEL), "big") else {
            panic!("not taken");
        };
        assert_eq!(ext, "png");
        assert_eq!(bytes.len(), 70);
        // The claimed type doesn't matter; the bytes do.
        let claimed_jpeg = PIXEL.replace("image/png", "image/jpeg");
        assert!(matches!(
            Picture::parse(Some(&claimed_jpeg), "big"),
            Ok(Picture::New { ext: "png", .. })
        ));
    }

    #[test]
    fn refuses_what_isnt_an_image_flux_shows() {
        for value in [
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            "data:text/html;base64,PGI+aGk8L2I+",
            "data:image/png,not-base64",
            "linear-gradient(135deg, #000428, #004e92)",
            "https://example.com/avatar.png",
        ] {
            assert_eq!(
                Picture::parse(Some(value), "big"),
                Err(UNSUPPORTED),
                "{value}"
            );
        }
        let huge = format!("data:image/png;base64,{}", "A".repeat(MAX_DATA_URL_LEN));
        assert_eq!(Picture::parse(Some(&huge), "big"), Err("big"));
        assert_eq!(Picture::parse(None, "big"), Ok(Picture::Clear));
    }

    #[test]
    fn knows_its_own_urls_and_paths_on_any_host() {
        let name = format!("{HASH}.webp");
        for value in [
            format!("{URL_PATH}{name}"),
            format!("https://flux.example.com{URL_PATH}{name}"),
            format!("http://localhost:3001{URL_PATH}{name}"),
        ] {
            assert_eq!(
                Picture::parse(Some(&value), "big"),
                Ok(Picture::Stored(name.clone()))
            );
        }
        for value in [
            format!("{URL_PATH}{HASH}.svg"),
            format!("{URL_PATH}../{HASH}.png"),
            format!("{URL_PATH}{}.png", &HASH[1..]),
            format!("/api/files/{HASH}.png"),
        ] {
            assert_eq!(
                Picture::parse(Some(&value), "big"),
                Err(UNSUPPORTED),
                "{value}"
            );
        }
    }

    #[test]
    fn public_puts_stored_paths_on_the_public_address() {
        let path = format!("{URL_PATH}{HASH}.png");
        assert_eq!(
            public("https://flux.example.com", Some(path.clone())),
            Some(format!("https://flux.example.com{path}"))
        );
        assert_eq!(public("https://flux.example.com", None), None);
        assert_eq!(
            public("https://flux.example.com", Some(PIXEL.into())).as_deref(),
            Some(PIXEL)
        );
    }
}
