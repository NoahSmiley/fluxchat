//! The audit log as admins read it (crate::audit).

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

use crate::audit::{Action, RETENTION_DAYS};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::profile_images;
use crate::AppState;

/// Entries in a page.
const PAGE_SIZE: usize = 50;

#[derive(Deserialize)]
pub struct AuditLogQuery {
    /// One action, or several separated by commas (a group of them).
    action: Option<String>,
    /// Who acted: a user id.
    actor: Option<String>,
    /// The last entry of the page before: its `id`.
    cursor: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Actor {
    id: String,
    username: String,
    /// Their avatar, as an absolute URL.
    image: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    id: i64,
    action: String,
    target_type: String,
    target_id: Option<String>,
    /// The target's name when it was done.
    target_name: Option<String>,
    details: Value,
    created_at: String,
    actor: Actor,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogPage {
    /// Newest first.
    items: Vec<Entry>,
    /// Pass back as `cursor` for the next, older page.
    cursor: Option<i64>,
    has_more: bool,
    /// Everyone who appears in the log, for the who filter.
    actors: Vec<Actor>,
    retention_days: i64,
}

#[derive(sqlx::FromRow)]
struct Row {
    id: i64,
    action: String,
    target_type: String,
    target_id: Option<String>,
    target_name: Option<String>,
    details: Option<String>,
    created_at: String,
    actor_id: String,
    actor_username: Option<String>,
    actor_image: Option<String>,
}

/// GET /api/servers/{serverId}/audit-log: for the owner and admins, newest first, 50 at a time.
/// `action` and `actor` narrow it; `cursor` asks for the page after the one that ended there.
pub async fn list(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(server_id): Path<String>,
    Query(query): Query<AuditLogQuery>,
) -> AppResult<Json<AuditLogPage>> {
    membership::require_admin(&state.db, &user.id, &server_id).await?;
    let actions = match query.action.as_deref().filter(|a| !a.is_empty()) {
        Some(names) => names
            .split(',')
            .map(|name| Action::parse(name.trim()).map(Action::as_str))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| AppError::bad_request("Unknown action"))?,
        None => Vec::new(),
    };

    // Each filter keeps the query on one of the table's indexes, read from the cursor down.
    let mut sql = String::from(
        r#"SELECT a.id, a.action, a.target_type, a.target_id, a.target_name, a.details,
                  a.created_at, a.actor_id, u.username AS actor_username, u.image AS actor_image
           FROM audit_log a LEFT JOIN "user" u ON u.id = a.actor_id
           WHERE a.server_id = ?"#,
    );
    if !actions.is_empty() {
        let marks = vec!["?"; actions.len()].join(", ");
        sql.push_str(&format!(" AND a.action IN ({marks})"));
    }
    if query.actor.is_some() {
        sql.push_str(" AND a.actor_id = ?");
    }
    if query.cursor.is_some() {
        // Entries made in the same instant are ordered by id.
        sql.push_str(
            " AND (a.created_at, a.id) < (SELECT created_at, id FROM audit_log WHERE id = ?)",
        );
    }
    sql.push_str(&format!(
        " ORDER BY a.created_at DESC, a.id DESC LIMIT {}",
        PAGE_SIZE + 1
    ));

    let mut rows = sqlx::query_as::<_, Row>(&sql).bind(&server_id);
    for action in &actions {
        rows = rows.bind(*action);
    }
    if let Some(actor) = &query.actor {
        rows = rows.bind(actor);
    }
    if let Some(cursor) = query.cursor {
        rows = rows.bind(cursor);
    }
    let mut rows = rows.fetch_all(&state.db).await?;
    // The extra row only says that there are older ones.
    let has_more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);

    let public_url = &state.config.public_url;
    let actor = |id: String, username: Option<String>, image: Option<String>| Actor {
        id,
        username: username.unwrap_or_else(|| "Unknown".to_string()),
        image: profile_images::public(public_url, image),
    };
    let items: Vec<Entry> = rows
        .into_iter()
        .map(|row| Entry {
            id: row.id,
            action: row.action,
            target_type: row.target_type,
            target_id: row.target_id,
            target_name: row.target_name,
            details: row
                .details
                .and_then(|d| serde_json::from_str(&d).ok())
                .unwrap_or_else(|| Value::Object(Default::default())),
            created_at: row.created_at,
            actor: actor(row.actor_id, row.actor_username, row.actor_image),
        })
        .collect();

    let mut actors: Vec<Actor> = sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
        r#"SELECT a.actor_id, u.username, u.image
           FROM (SELECT DISTINCT actor_id FROM audit_log WHERE server_id = ?) a
           LEFT JOIN "user" u ON u.id = a.actor_id"#,
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await?
    .into_iter()
    .map(|(id, username, image)| actor(id, username, image))
    .collect();
    actors.sort_by_key(|a| a.username.to_lowercase());

    Ok(Json(AuditLogPage {
        cursor: items.last().map(|entry| entry.id),
        items,
        has_more,
        actors,
        retention_days: RETENTION_DAYS,
    }))
}
