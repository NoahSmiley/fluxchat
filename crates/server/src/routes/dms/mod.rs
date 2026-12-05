mod messages;

pub use messages::{list_dm_messages, search_dm_messages};

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::profile_images;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDmRequest {
    user_id: String,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct DmOtherUser {
    id: String,
    username: String,
    image: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DmChannelResponse {
    id: String,
    other_user: DmOtherUser,
    created_at: String,
}

/// The two participants of a DM channel, if it exists.
pub(crate) async fn dm_participants(
    db: &sqlx::SqlitePool,
    dm_channel_id: &str,
) -> sqlx::Result<Option<(String, String)>> {
    sqlx::query_as("SELECT user1_id, user2_id FROM dm_channels WHERE id = ?")
        .bind(dm_channel_id)
        .fetch_optional(db)
        .await
}

/// GET /api/dms
pub async fn list_dms(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
) -> AppResult<Json<Vec<DmChannelResponse>>> {
    let rows = sqlx::query_as::<_, (String, String, String, String, Option<String>)>(
        r#"SELECT d.id, d.created_at, u.id, u.username, u.image
           FROM dm_channels d
           JOIN "user" u ON u.id = CASE WHEN d.user1_id = ?1 THEN d.user2_id ELSE d.user1_id END
           WHERE d.user1_id = ?1 OR d.user2_id = ?1"#,
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;

    let public_url = &state.config.public_url;
    let dms = rows
        .into_iter()
        .map(
            |(id, created_at, other_id, username, image)| DmChannelResponse {
                id,
                other_user: DmOtherUser {
                    id: other_id,
                    username,
                    image: profile_images::public(public_url, image),
                },
                created_at,
            },
        )
        .collect();
    Ok(Json(dms))
}

/// POST /api/dms. Returns the existing channel with this user if there is one.
pub async fn create_dm(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Json(body): Json<CreateDmRequest>,
) -> AppResult<Json<DmChannelResponse>> {
    let other_user =
        sqlx::query_as::<_, DmOtherUser>(r#"SELECT id, username, image FROM "user" WHERE id = ?"#)
            .bind(&body.user_id)
            .fetch_optional(&state.db)
            .await?
            .map(|user| DmOtherUser {
                image: profile_images::public(&state.config.public_url, user.image),
                ..user
            })
            .ok_or_else(|| AppError::not_found("User not found"))?;

    // Each pair is stored once, lowest id first; idx_dm_channels_pair keeps it unique.
    let (user1, user2) = if user.id < body.user_id {
        (&user.id, &body.user_id)
    } else {
        (&body.user_id, &user.id)
    };
    sqlx::query("INSERT OR IGNORE INTO dm_channels (id, user1_id, user2_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(user1)
        .bind(user2)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(&state.db)
        .await?;
    let (id, created_at) = sqlx::query_as::<_, (String, String)>(
        "SELECT id, created_at FROM dm_channels WHERE user1_id = ? AND user2_id = ?",
    )
    .bind(user1)
    .bind(user2)
    .fetch_one(&state.db)
    .await?;

    Ok(Json(DmChannelResponse {
        id,
        other_user,
        created_at,
    }))
}
