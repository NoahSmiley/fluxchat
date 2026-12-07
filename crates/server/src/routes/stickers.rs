//! The server's stickers: one set per server, uploaded, renamed and deleted by its admins and
//! sent by every member, in channels and DMs. A sticker is an image upload (PNG or APNG, GIF or
//! WebP, judged by its bytes, never its name or declared type), at most 512 KB and 1024 pixels on
//! a side. A message is a sticker when its text, after a reply quote if any, is exactly
//! `<sticker:ID>`: text is all a DM carries, so channels and DMs share the one form.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::HashSet;
use std::sync::Arc;

use crate::audit::{self, Action, Target};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::profile_images;
use crate::ws::events::ServerEvent;
use crate::AppState;

pub const MAX_STICKER_BYTES: usize = 512 * 1024;
pub const MAX_STICKER_SIDE: u32 = 1024;
const MAX_NAME_CHARS: usize = 30;

const SELECT_STICKER: &str = r#"
    SELECT s.id, s.server_id, s.name, s.attachment_id, s.filename, s.content_type, s.width, s.height,
           s.uploader_id, COALESCE(u.username, 'Unknown') AS uploader_username, u.image AS uploader_image,
           s.created_at
    FROM stickers s
    JOIN "user" u ON u.id = s.uploader_id"#;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Sticker {
    id: String,
    server_id: String,
    name: String,
    attachment_id: String,
    filename: String,
    /// What its bytes are: `image/png` (APNG too), `image/gif` or `image/webp`.
    content_type: String,
    width: i64,
    height: i64,
    uploader_id: String,
    uploader_username: String,
    uploader_image: Option<String>,
    created_at: String,
}

impl Sticker {
    /// The uploader's avatar as a URL on `public_url`.
    fn with_public_image(self, public_url: &str) -> Self {
        Self {
            uploader_image: profile_images::public(public_url, self.uploader_image),
            ..self
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateStickerRequest {
    name: String,
    attachment_id: String,
}

#[derive(Deserialize)]
pub struct RenameStickerRequest {
    name: String,
}

/// What a sticker's bytes are, and its pixel size: PNG (APNG included), GIF or WebP. `None` for
/// anything else (JPEG, SVG, a text file named `.png`).
pub fn sniff_sticker(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    let (mime, width, height) = crate::embeds::media::sniff_image(bytes)?;
    matches!(mime, "image/png" | "image/gif" | "image/webp").then_some((mime, width, height))
}

/// The sticker a message is: its text, after a reply quote if any (a first line starting with
/// "> "), is exactly `<sticker:ID>`. Anything else around the token makes it ordinary text.
pub fn sticker_in(content: &str) -> Option<&str> {
    let body = match content.split_once('\n') {
        Some((quote, rest)) if quote.starts_with("> ") => rest,
        Some(_) => return None,
        None => content,
    };
    body.strip_prefix("<sticker:")?
        .strip_suffix('>')
        .filter(|id| !id.is_empty() && id.len() <= 64)
        .filter(|id| id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

/// Whether sticker `id` is one of the stickers of the server that owns `channel_id`.
pub async fn usable_in_channel(db: &SqlitePool, id: &str, channel_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM stickers s JOIN channels c ON c.server_id = s.server_id
                       WHERE s.id = ? AND c.id = ?)",
    )
    .bind(id)
    .bind(channel_id)
    .fetch_one(db)
    .await
}

/// A name as kept: trimmed, runs of spaces made one; 1 to 30 letters, numbers, spaces, - and _.
fn clean_name(raw: &str) -> AppResult<String> {
    let name = raw
        .split(' ')
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let length = name.chars().count();
    let valid = (1..=MAX_NAME_CHARS).contains(&length)
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || c == ' ' || c == '-' || c == '_');
    if !valid {
        return Err(AppError::bad_request(
            "Sticker names are 1 to 30 letters, numbers, spaces, - and _",
        ));
    }
    Ok(name)
}

/// 409 if another of the server's stickers (not `except`) has `name`, whatever its case.
async fn check_name_free(
    db: &SqlitePool,
    server_id: &str,
    name: &str,
    except: Option<&str>,
) -> AppResult<()> {
    let names: Vec<(String, String)> =
        sqlx::query_as("SELECT id, name FROM stickers WHERE server_id = ?")
            .bind(server_id)
            .fetch_all(db)
            .await?;
    let wanted = name.to_lowercase();
    if names
        .iter()
        .any(|(id, taken)| Some(id.as_str()) != except && taken.to_lowercase() == wanted)
    {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            format!("There is already a sticker named {name}"),
        ));
    }
    Ok(())
}

async fn sticker_by_id(state: &AppState, id: &str) -> AppResult<Sticker> {
    let sticker: Sticker = sqlx::query_as(&format!("{SELECT_STICKER} WHERE s.id = ?"))
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("Sticker not found"))?;
    Ok(sticker.with_public_image(&state.config.public_url))
}

/// Tells every member's app to load the server's set again, so pickers and messages stay current.
async fn announce(state: &AppState, server_id: &str) -> sqlx::Result<()> {
    let members: HashSet<String> =
        sqlx::query_scalar("SELECT user_id FROM memberships WHERE server_id = ?")
            .bind(server_id)
            .fetch_all(&state.db)
            .await?
            .into_iter()
            .collect();
    let event = ServerEvent::StickersChanged {
        server_id: server_id.to_string(),
    };
    state.gateway.send_to_users(&members, &event, None).await;
    Ok(())
}

/// GET /api/servers/{serverId}/stickers: the set, in upload order.
pub async fn list_stickers(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Vec<Sticker>>> {
    membership::require_member(&state.db, &user.id, &server_id).await?;
    let stickers: Vec<Sticker> = sqlx::query_as(&format!(
        "{SELECT_STICKER} WHERE s.server_id = ? ORDER BY s.created_at ASC, s.id ASC"
    ))
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?;
    let public_url = &state.config.public_url;
    Ok(Json(
        stickers
            .into_iter()
            .map(|sticker| sticker.with_public_image(public_url))
            .collect(),
    ))
}

/// POST /api/servers/{serverId}/stickers, admins only. The image is one of the caller's uploads,
/// checked by its bytes: its type, size and pixel size.
pub async fn create_sticker(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Json(body): Json<CreateStickerRequest>,
) -> AppResult<(StatusCode, Json<Sticker>)> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let name = clean_name(&body.name)?;

    let (attachment_id, filename, size) = sqlx::query_as::<_, (String, String, i64)>(
        "SELECT id, filename, size FROM attachments WHERE id = ? AND uploader_id = ?",
    )
    .bind(&body.attachment_id)
    .bind(&user.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::bad_request("Upload the image first"))?;
    let too_large = || {
        AppError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Stickers are 512 KB or smaller",
        )
    };
    if size > MAX_STICKER_BYTES as i64 {
        return Err(too_large());
    }
    let path = super::files::stored_path(&state.config.upload_dir, &attachment_id, &filename);
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| AppError::bad_request("Upload the image again"))?;
    if bytes.len() > MAX_STICKER_BYTES {
        return Err(too_large());
    }
    let (content_type, width, height) = sniff_sticker(&bytes)
        .ok_or_else(|| AppError::bad_request("Stickers are PNG, APNG, GIF or WebP images"))?;
    if width > MAX_STICKER_SIDE || height > MAX_STICKER_SIDE {
        return Err(AppError::bad_request(
            "Stickers are at most 1024 pixels on a side",
        ));
    }
    check_name_free(&state.db, &server_id, &name, None).await?;

    let id = uuid::Uuid::new_v4().to_string();
    let mut tx = state.db.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO stickers (id, server_id, name, attachment_id, filename, content_type, width, height, uploader_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&server_id)
    .bind(&name)
    .bind(&attachment_id)
    .bind(&filename)
    .bind(content_type)
    .bind(width)
    .bind(height)
    .bind(&user.id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(&mut *tx)
    .await;
    match inserted {
        Ok(_) => {}
        // Another admin took the name a moment before.
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                format!("There is already a sticker named {name}"),
            ));
        }
        Err(e) => return Err(e.into()),
    }
    // Served as what its bytes are, whatever type the upload declared.
    sqlx::query("UPDATE attachments SET content_type = ?, width = ?, height = ? WHERE id = ?")
        .bind(content_type)
        .bind(width)
        .bind(height)
        .bind(&attachment_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let target = Target::new("sticker", &id, &name);
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::StickerCreate,
        target,
        None,
    )
    .await;

    announce(&state, &server_id).await?;
    Ok((StatusCode::CREATED, Json(sticker_by_id(&state, &id).await?)))
}

/// PATCH /api/servers/{serverId}/stickers/{stickerId}, admins only: renames it.
pub async fn rename_sticker(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, sticker_id)): Path<(String, String)>,
    Json(body): Json<RenameStickerRequest>,
) -> AppResult<Json<Sticker>> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let name = clean_name(&body.name)?;
    check_name_free(&state.db, &server_id, &name, Some(&sticker_id)).await?;
    // Its name before, for the record only: the rename goes ahead without it.
    let old_name: Option<String> =
        sqlx::query_scalar("SELECT name FROM stickers WHERE id = ? AND server_id = ?")
            .bind(&sticker_id)
            .bind(&server_id)
            .fetch_optional(&state.db)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("Reading sticker {sticker_id} before its rename: {e}");
                None
            });
    let renamed = sqlx::query("UPDATE stickers SET name = ? WHERE id = ? AND server_id = ?")
        .bind(&name)
        .bind(&sticker_id)
        .bind(&server_id)
        .execute(&state.db)
        .await;
    match renamed {
        Ok(done) if done.rows_affected() == 0 => {
            return Err(AppError::not_found("Sticker not found"));
        }
        Ok(_) => {}
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                format!("There is already a sticker named {name}"),
            ));
        }
        Err(e) => return Err(e.into()),
    }
    if let Some(old_name) = old_name {
        let mut changes = audit::Changes::new();
        audit::change(&mut changes, "name", old_name.as_str(), name.as_str());
        if !changes.is_empty() {
            let target = Target::new("sticker", &sticker_id, &old_name);
            let details = Some(changes.into());
            let action = Action::StickerUpdate;
            audit::record(&state.db, &server_id, &user.id, action, target, details).await;
        }
    }

    announce(&state, &server_id).await?;
    Ok(Json(sticker_by_id(&state, &sticker_id).await?))
}

/// DELETE /api/servers/{serverId}/stickers/{stickerId}, admins only. Messages that were it say
/// "Sticker" from then on.
pub async fn delete_sticker(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path((server_id, sticker_id)): Path<(String, String)>,
) -> AppResult<StatusCode> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let deleted: Option<String> =
        sqlx::query_scalar("DELETE FROM stickers WHERE id = ? AND server_id = ? RETURNING name")
            .bind(&sticker_id)
            .bind(&server_id)
            .fetch_optional(&state.db)
            .await?;
    let Some(name) = deleted else {
        return Err(AppError::not_found("Sticker not found"));
    };
    let target = Target::new("sticker", &sticker_id, &name);
    audit::record(
        &state.db,
        &server_id,
        &user.id,
        Action::StickerDelete,
        target,
        None,
    )
    .await;

    announce(&state, &server_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sticker_is_the_whole_message_after_a_reply_quote() {
        let id = "5b0c1f0e-1111-4000-8000-000000000001";
        assert_eq!(sticker_in(&format!("<sticker:{id}>")), Some(id));
        assert_eq!(
            sticker_in(&format!("> @noah: look at this\n<sticker:{id}>")),
            Some(id)
        );
        for text in [
            format!("hi <sticker:{id}>"),
            format!("<sticker:{id}> hi"),
            format!(" <sticker:{id}>"),
            format!("hello\n<sticker:{id}>"),
            format!("> quote\n> more\n<sticker:{id}>"),
            "<sticker:>".to_string(),
            "<sticker:../etc>".to_string(),
        ] {
            assert_eq!(sticker_in(&text), None, "{text:?}");
        }
    }

    #[test]
    fn names_are_letters_numbers_spaces_dashes_and_underscores() {
        assert_eq!(clean_name("  thumbs   up ").unwrap(), "thumbs up");
        assert_eq!(clean_name("wave_hi-2").unwrap(), "wave_hi-2");
        assert_eq!(clean_name("café").unwrap(), "café");
        assert!(clean_name(&"a".repeat(30)).is_ok());
        for bad in [
            "",
            "   ",
            &"a".repeat(31),
            "no:colons",
            "<b>",
            "dot.dot",
            "tab\tname",
        ] {
            assert!(clean_name(bad).is_err(), "{bad:?}");
        }
    }
}
