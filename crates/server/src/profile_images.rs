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
    let bytes = decode_base64(data)?;
    let ext = match image_mime(&bytes)? {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return None,
    };
    Some((bytes, ext))
}

/// Standard base64 (`+` and `/`), padded or not; `None` for anything else.
fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let text = text
        .strip_suffix("==")
        .or_else(|| text.strip_suffix('='))
        .unwrap_or(text);
    let mut out = Vec::with_capacity(text.len() / 4 * 3 + 2);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    // A lone character at the end holds no whole byte.
    (bits < 6).then_some(out)
}

/// SHA-256, in lowercase hex.
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut hash: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    // The message, a 1 bit, zeros to 56 bytes mod 64, and its length in bits.
    let mut tail = Vec::with_capacity(128);
    let whole = data.len() / 64 * 64;
    tail.extend_from_slice(&data[whole..]);
    tail.push(0x80);
    while tail.len() % 64 != 56 {
        tail.push(0);
    }
    tail.extend_from_slice(&(data.len() as u64 * 8).to_be_bytes());

    for block in data[..whole].chunks_exact(64).chain(tail.chunks_exact(64)) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = hash;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ (!e & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(choice)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (word, add) in hash.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *word = word.wrapping_add(add);
        }
    }
    hash.iter().map(|word| format!("{word:08x}")).collect()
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
    let name = format!("{}.{ext}", sha256_hex(bytes));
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
    fn sha256_matches_the_standard_vectors() {
        let cases: [(&[u8], &str); 4] = [
            (
                b"",
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            ),
            (
                b"abc",
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            ),
            (
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
                "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
            ),
            (
                &[b'a'; 1000],
                "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3",
            ),
        ];
        for (data, hex) in cases {
            assert_eq!(sha256_hex(data), hex, "{} bytes", data.len());
        }
    }

    #[test]
    fn base64_decodes_padded_and_unpadded_and_refuses_the_rest() {
        assert_eq!(decode_base64("aGk=").as_deref(), Some(&b"hi"[..]));
        assert_eq!(decode_base64("aGk").as_deref(), Some(&b"hi"[..]));
        assert_eq!(
            decode_base64("aGVsbG8+Pw==").as_deref(),
            Some(&b"hello>?"[..])
        );
        assert_eq!(decode_base64("").as_deref(), Some(&b""[..]));
        assert_eq!(decode_base64("aGk*"), None);
        assert_eq!(decode_base64("a"), None);
        assert_eq!(decode_base64("aG k="), None);
    }

    #[test]
    fn takes_image_data_urls_by_their_bytes() {
        let Ok(Picture::New { bytes, ext }) = Picture::parse(Some(PIXEL), "big") else {
            panic!("not taken");
        };
        assert_eq!(ext, "png");
        assert_eq!(bytes.len(), 70);
        assert_eq!(
            sha256_hex(&bytes),
            "497790947d4666760ce38f3c00e852c71fdb66cae849bae8e9ede352719e1581"
        );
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
