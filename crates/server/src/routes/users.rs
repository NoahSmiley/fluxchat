use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::{SOUND_URL_COLUMNS, SOUND_URL_JOINS};
use crate::ws::events::ServerEvent;
use crate::AppState;

const RING_STYLES: &[&str] = &[
    "default", "chroma", "pulse", "wave", "ember", "frost", "neon", "galaxy", "none",
];

/// Avatars and banners are stored inline as data URLs.
const MAX_IMAGE_LEN: usize = 5_000_000;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    id: String,
    username: String,
    email: String,
    image: Option<String>,
    ring_style: String,
    ring_spin: bool,
    steam_id: Option<String>,
    ring_pattern_seed: Option<i64>,
    banner_css: Option<String>,
    banner_pattern_seed: Option<i64>,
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
    ring_style: Option<String>,
    ring_spin: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    steam_id: Option<Value>,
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
    image: Option<Option<&'a str>>,
    ring_style: Option<&'a str>,
    ring_spin: Option<bool>,
    steam_id: Option<Option<&'a str>>,
    banner_css: Option<Option<&'a str>>,
    intro_sound_attachment_id: Option<Option<&'a str>>,
    exit_sound_attachment_id: Option<Option<&'a str>>,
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
            if image.is_some_and(|i| i.len() > MAX_IMAGE_LEN) {
                return Err(AppError::bad_request("Image too large (max ~4MB)"));
            }
            changes.image = Some(image);
        }

        if let Some(style) = body.ring_style.as_deref() {
            if !RING_STYLES.contains(&style) {
                return Err(AppError::bad_request("Invalid ring style"));
            }
            changes.ring_style = Some(style);
        }

        changes.ring_spin = body.ring_spin;

        changes.steam_id = match nullable_text(&body.steam_id) {
            Some(None) => Some(None),
            Some(Some(id)) if !id.trim().is_empty() => Some(Some(id.trim())),
            _ => None,
        };

        if let Some(banner) = nullable_text(&body.banner_css) {
            if banner.is_some_and(|b| b.len() > MAX_IMAGE_LEN) {
                return Err(AppError::bad_request("Banner image too large (max ~4MB)"));
            }
            changes.banner_css = Some(banner);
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
            && self.ring_style.is_none()
            && self.ring_spin.is_none()
            && self.steam_id.is_none()
            && self.banner_css.is_none()
            && self.intro_sound_attachment_id.is_none()
            && self.exit_sound_attachment_id.is_none()
    }

    async fn apply(&self, db: &SqlitePool, user_id: &str) -> sqlx::Result<()> {
        let mut sql = QueryBuilder::<Sqlite>::new(r#"UPDATE "user" SET updatedAt = "#);
        sql.push_bind(chrono::Utc::now().to_rfc3339());
        if let Some(username) = self.username {
            sql.push(", username = ").push_bind(username);
            sql.push(", name = ").push_bind(username);
        }
        let nullable_columns = [
            ("image", self.image),
            ("steam_id", self.steam_id),
            ("banner_css", self.banner_css),
            ("intro_sound_attachment_id", self.intro_sound_attachment_id),
            ("exit_sound_attachment_id", self.exit_sound_attachment_id),
        ];
        for (column, value) in nullable_columns {
            if let Some(value) = value {
                sql.push(format_args!(", {column} = ")).push_bind(value);
            }
        }
        if let Some(style) = self.ring_style {
            sql.push(", ring_style = ").push_bind(style);
        }
        if let Some(spin) = self.ring_spin {
            sql.push(", ring_spin = ").push_bind(spin);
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

async fn fetch_profile(db: &SqlitePool, user_id: &str) -> sqlx::Result<Option<Profile>> {
    sqlx::query_as(&format!(
        r#"SELECT u.id, u.username, u.email, u.image, u.ring_style, u.ring_spin, u.steam_id,
                  u.ring_pattern_seed, u.banner_css, u.banner_pattern_seed, u.status, {SOUND_URL_COLUMNS}
           FROM "user" u
           {SOUND_URL_JOINS}
           WHERE u.id = ?"#
    ))
    .bind(user_id)
    .fetch_optional(db)
    .await
}

/// GET /api/users/me
pub async fn get_me(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Profile>> {
    fetch_profile(&state.db, &user.id)
        .await?
        .map(Json)
        .ok_or_else(|| AppError::not_found("User not found"))
}

/// PATCH /api/users/me
pub async fn update_me(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<UpdateUserRequest>,
) -> AppResult<Json<Profile>> {
    let changes = ProfileChanges::validate(&state.db, &user.id, &body).await?;
    if changes.is_empty() {
        return Err(AppError::bad_request("No fields to update"));
    }
    changes
        .apply(&state.db, &user.id)
        .await
        .map_err(|e| match e {
            // Someone else claimed the username between the check and the update.
            sqlx::Error::Database(db) if db.is_unique_violation() => username_taken(),
            e => e.into(),
        })?;

    let profile = fetch_profile(&state.db, &user.id).await?.ok_or_else(|| {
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
                image: changes.image.map(|image| image.map(str::to_string)),
                ring_style: changes.ring_style.map(str::to_string),
                ring_spin: changes.ring_spin,
                ring_pattern_seed: None,
                banner_css: None,
                banner_pattern_seed: None,
            },
            None,
        )
        .await;

    Ok(Json(profile))
}
