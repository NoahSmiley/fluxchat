//! Making accounts, and starting their sessions.

use sqlx::SqliteConnection;

use super::{SessionResponse, SessionUser};
use crate::auth;
use crate::error::AppResult;
use crate::AppState;

/// Starts a session for `user_id`.
pub(super) async fn start_session(state: &AppState, conn: &mut SqliteConnection, user_id: &str) -> AppResult<SessionResponse> {
    let (username, email, image): (String, String, Option<String>) =
        sqlx::query_as(r#"SELECT username, email, image FROM "user" WHERE id = ?"#)
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?;
    let token = auth::create_session(conn, user_id).await?;
    Ok(SessionResponse {
        user: SessionUser {
            id: user_id.to_string(),
            email,
            username,
            image: crate::profile_images::public(&state.config.public_url, image),
        },
        token,
    })
}

pub(super) async fn find_by_email(conn: &mut SqliteConnection, email: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar(r#"SELECT id FROM "user" WHERE LOWER(email) = ?"#)
        .bind(email)
        .fetch_optional(conn)
        .await
}

/// Who has `username`, however its letters are cased: names that differ only there are one name, as
/// signing in takes them (accounts::find_login).
pub(crate) async fn username_owner(conn: &mut SqliteConnection, username: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar(r#"SELECT id FROM "user" WHERE LOWER(username) = LOWER(?) LIMIT 1"#)
        .bind(username)
        .fetch_optional(conn)
        .await
}

/// A new account called `username`, which must be free and valid; its id. Its address is its id's:
/// nobody is asked for an email, and nothing is ever sent.
pub(super) async fn create_account(conn: &mut SqliteConnection, username: &str) -> sqlx::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    insert_user(conn, &id, &format!("{id}@flux.invalid"), username).await?;
    Ok(id)
}

/// A new user with an address of the caller's (test deployments); their id.
pub(super) async fn create_user(conn: &mut SqliteConnection, email: &str, username: &str) -> sqlx::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    insert_user(conn, &id, email, username).await?;
    Ok(id)
}

async fn insert_user(conn: &mut SqliteConnection, id: &str, email: &str, username: &str) -> sqlx::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "user" (id, name, username, email, emailVerified, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, 0, ?, ?)"#,
    )
    .bind(id)
    .bind(username)
    .bind(username)
    .bind(email)
    .bind(&now)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(())
}

/// Adds the user to the server `server_id`, or to the oldest one, and returns its id and their role
/// there. If there is none, founds a "flux" server with a #general channel, which they own.
pub(super) async fn join_server(
    conn: &mut SqliteConnection,
    user_id: &str,
    server_id: Option<String>,
) -> sqlx::Result<(String, &'static str)> {
    let now = chrono::Utc::now().to_rfc3339();
    let existing: Option<String> = match server_id {
        Some(id) => Some(id),
        None => {
            sqlx::query_scalar("SELECT id FROM servers ORDER BY created_at ASC LIMIT 1")
                .fetch_optional(&mut *conn)
                .await?
        }
    };

    let (server_id, role) = match existing {
        Some(id) => (id, "member"),
        None => (found_server(conn, user_id, &now).await?, "owner"),
    };

    sqlx::query(
        "INSERT OR IGNORE INTO memberships (user_id, server_id, role, joined_at, role_updated_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(&server_id)
    .bind(role)
    .bind(&now)
    .bind(&now)
    .execute(&mut *conn)
    .await?;
    Ok((server_id, role))
}

async fn found_server(conn: &mut SqliteConnection, owner_id: &str, now: &str) -> sqlx::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO servers (id, name, owner_id, invite_code, created_at) VALUES (?, 'flux', ?, 'none', ?)")
        .bind(&id)
        .bind(owner_id)
        .bind(now)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, parent_id, position, created_at)
         VALUES (?, ?, 'general', 'text', NULL, 0, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .bind(now)
    .execute(&mut *conn)
    .await?;
    Ok(id)
}

/// The first server gets a Lobby room alongside #general.
pub(super) async fn create_lobby(conn: &mut SqliteConnection, server_id: &str) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO channels (id, server_id, name, type, parent_id, position, is_room, created_at)
         VALUES (?, ?, 'Lobby', 'voice', NULL, 1, 1, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(server_id)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(conn)
    .await?;
    Ok(())
}
