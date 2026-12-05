use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::{SOUND_URL_COLUMNS, SOUND_URL_JOINS};
use crate::profile_images::{self, Picture};
use crate::ws::events::ServerEvent;
use crate::AppState;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    id: String,
    username: String,
    email: String,
    image: Option<String>,
    banner_css: Option<String>,
    status: String,
    intro_sound_url: Option<String>,
    exit_sound_url: Option<String>,
}

/// Nullable fields are `Option<Value>` so that `null` (clear the field) can be
/// told apart from an absent field (leave it alone).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateUserRequest {
    username: Option<String>,
    #[serde(default, deserialize_with = "present")]
    image: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    intro_sound_attachment_id: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    exit_sound_attachment_id: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    banner_css: Option<Value>,
}

/// Keeps an explicit `null` as `Some(Value::Null)`.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

/// A nullable text field: `null` clears it, a string sets it, anything else is ignored.
fn nullable_text(value: &Option<Value>) -> Option<Option<&str>> {
    match value.as_ref()? {
        Value::Null => Some(None),
        Value::String(s) => Some(Some(s)),
        _ => None,
    }
}

/// The validated changes from a profile update request.
#[derive(Default)]
struct ProfileChanges<'a> {
    username: Option<&'a str>,
    /// Avatar and header: data URLs from the client, kept as files once everything checks out.
    image: Option<Picture>,
    banner_css: Option<Picture>,
    intro_sound_attachment_id: Option<Option<&'a str>>,
    exit_sound_attachment_id: Option<Option<&'a str>>,
}

/// The pictures of a profile update, stored: the paths for the user's row, `None` to clear.
#[derive(Default)]
struct StoredPictures {
    image: Option<Option<String>>,
    banner_css: Option<Option<String>>,
}

impl<'a> ProfileChanges<'a> {
    /// Validates every field before anything is written, so a bad field
    /// rejects the whole request.
    async fn validate(
        db: &SqlitePool,
        user_id: &str,
        body: &'a UpdateUserRequest,
    ) -> AppResult<Self> {
        let mut changes = Self::default();

        if let Some(username) = body.username.as_deref().map(str::trim) {
            flux_shared::validation::validate_username(username).map_err(AppError::bad_request)?;
            let owner: Option<String> =
                sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = ?"#)
                    .bind(username)
                    .fetch_optional(db)
                    .await?;
            if owner.is_some_and(|id| id != user_id) {
                return Err(username_taken());
            }
            changes.username = Some(username);
        }

        if let Some(image) = nullable_text(&body.image) {
            let picture = Picture::parse(image, "Image too large (max ~4MB)")
                .map_err(AppError::bad_request)?;
            changes.image = Some(picture);
        }

        if let Some(banner) = nullable_text(&body.banner_css) {
            let picture = Picture::parse(banner, "Banner image too large (max ~4MB)")
                .map_err(AppError::bad_request)?;
            changes.banner_css = Some(picture);
        }

        changes.intro_sound_attachment_id =
            own_attachment(db, user_id, &body.intro_sound_attachment_id).await?;
        changes.exit_sound_attachment_id =
            own_attachment(db, user_id, &body.exit_sound_attachment_id).await?;

        Ok(changes)
    }

    fn is_empty(&self) -> bool {
        self.username.is_none()
            && self.image.is_none()
            && self.banner_css.is_none()
            && self.intro_sound_attachment_id.is_none()
            && self.exit_sound_attachment_id.is_none()
    }

    /// Keeps the new avatar and header as files, once every field has checked out.
    async fn store_pictures(&mut self, upload_dir: &str) -> AppResult<StoredPictures> {
        let mut stored = StoredPictures::default();
        if let Some(picture) = self.image.take() {
            stored.image = Some(picture.store(upload_dir).await?);
        }
        if let Some(picture) = self.banner_css.take() {
            stored.banner_css = Some(picture.store(upload_dir).await?);
        }
        Ok(stored)
    }

    async fn apply(
        &self,
        db: &SqlitePool,
        user_id: &str,
        pictures: &StoredPictures,
    ) -> sqlx::Result<()> {
        let mut sql = QueryBuilder::<Sqlite>::new(r#"UPDATE "user" SET updatedAt = "#);
        sql.push_bind(chrono::Utc::now().to_rfc3339());
        if let Some(username) = self.username {
            sql.push(", username = ").push_bind(username);
            sql.push(", name = ").push_bind(username);
        }
        let nullable_columns = [
            ("image", pictures.image.as_ref().map(Option::as_deref)),
            (
                "banner_css",
                pictures.banner_css.as_ref().map(Option::as_deref),
            ),
            ("intro_sound_attachment_id", self.intro_sound_attachment_id),
            ("exit_sound_attachment_id", self.exit_sound_attachment_id),
        ];
        for (column, value) in nullable_columns {
            if let Some(value) = value {
                sql.push(format_args!(", {column} = ")).push_bind(value);
            }
        }
        sql.push(" WHERE id = ").push_bind(user_id);
        sql.build().execute(db).await?;
        Ok(())
    }
}

/// For a sound attachment field: the attachment must have been uploaded by the user.
async fn own_attachment<'a>(
    db: &SqlitePool,
    user_id: &str,
    field: &'a Option<Value>,
) -> AppResult<Option<Option<&'a str>>> {
    let value = nullable_text(field);
    if let Some(Some(attachment_id)) = value {
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM attachments WHERE id = ? AND uploader_id = ?)",
        )
        .bind(attachment_id)
        .bind(user_id)
        .fetch_one(db)
        .await?;
        if !owned {
            return Err(AppError::bad_request("Invalid attachment"));
        }
    }
    Ok(value)
}

fn username_taken() -> AppError {
    AppError::new(StatusCode::CONFLICT, "Username already taken")
}

/// The user's profile, with the avatar and header as URLs on `public_url`.
async fn fetch_profile(
    db: &SqlitePool,
    public_url: &str,
    user_id: &str,
) -> sqlx::Result<Option<Profile>> {
    let profile: Option<Profile> = sqlx::query_as(&format!(
        r#"SELECT u.id, u.username, u.email, u.image, u.banner_css,
                  u.status, {SOUND_URL_COLUMNS}
           FROM "user" u
           {SOUND_URL_JOINS}
           WHERE u.id = ?"#
    ))
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(profile.map(|profile| Profile {
        image: profile_images::public(public_url, profile.image),
        banner_css: profile_images::public(public_url, profile.banner_css),
        ..profile
    }))
}

/// PATCH /api/users/me. Avatars and headers come as data URLs and are kept as files; the answer
/// and the profile_update event give their URLs.
pub async fn update_me(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<UpdateUserRequest>,
) -> AppResult<Json<Profile>> {
    let mut changes = ProfileChanges::validate(&state.db, &user.id, &body).await?;
    if changes.is_empty() {
        return Err(AppError::bad_request("No fields to update"));
    }
    let pictures = changes.store_pictures(&state.config.upload_dir).await?;
    changes
        .apply(&state.db, &user.id, &pictures)
        .await
        .map_err(|e| match e {
            // Someone else claimed the username between the check and the update.
            sqlx::Error::Database(db) if db.is_unique_violation() => username_taken(),
            e => e.into(),
        })?;

    let public_url = &state.config.public_url;
    let profile = fetch_profile(&state.db, public_url, &user.id)
        .await?
        .ok_or_else(|| {
            AppError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to fetch updated profile",
            )
        })?;

    if let Some(username) = changes.username {
        state.gateway.rename_user(&user.id, username).await;
    }
    state
        .gateway
        .broadcast_all(
            &ServerEvent::ProfileUpdate {
                user_id: user.id,
                username: changes.username.map(str::to_string),
                image: pictures
                    .image
                    .map(|image| profile_images::public(public_url, image)),
            },
            None,
        )
        .await;

    Ok(Json(profile))
}
