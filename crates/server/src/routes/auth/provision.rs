//! Local accounts for people signing in for the first time.

use axum::{
    http::header::SET_COOKIE,
    response::{IntoResponse, Response},
    Json,
};
use sqlx::SqliteConnection;

use super::{SessionResponse, SessionUser};
use crate::auth;
use crate::error::AppResult;
use crate::validation::{is_username_char, MAX_USERNAME_LENGTH, MIN_USERNAME_LENGTH};
use crate::ws::events::ServerEvent;
use crate::AppState;

/// The local account of the Athion account with `email`, about to be signed in by any way in:
/// the Athion password (password::login), Athion's sign-in in the browser (sso_poll) and a setup
/// code (setup_code::redeem). Between this and start_session, each way takes in the account's
/// vault epoch (password::take_epoch), so the session it starts isn't ended for a password change
/// from before it.
pub(super) struct SigningIn {
    pub user: User,
    pub email: String,
}

/// Finds the user with `email`, or makes one (a username from `display_name`, a place in the
/// first server, the Lobby if it founds that server, and news of the new member for everyone),
/// and records that it signs in through Athion.
pub(super) async fn account(state: &AppState, email: &str, display_name: &str) -> AppResult<SigningIn> {
    let email = email.trim().to_lowercase();
    let display_name = display_name.trim();

    let mut tx = state.db.begin().await?;
    let (user, new_membership) = match find_by_email(&mut tx, &email).await? {
        Some(user) => (user, None),
        None => {
            let username = unique_username(&mut tx, display_name).await?;
            let user = create_user(&mut tx, &email, display_name, &username).await?;
            let (server_id, role) = join_default_server(&mut tx, &user.id).await?;
            if role == "owner" {
                create_lobby(&mut tx, &server_id).await?;
            }
            (user, Some((server_id, role)))
        }
    };
    link_athion_account(&mut tx, &user.id, &email).await?;
    tx.commit().await?;

    if let Some((server_id, role)) = new_membership {
        state
            .gateway
            .broadcast_all(&ServerEvent::MemberJoined {
                server_id,
                user_id: user.id.clone(),
                username: user.username.clone(),
                image: None,
                role: role.to_string(),
            })
            .await;
    }
    Ok(SigningIn { user, email })
}

/// Starts the session of the account being signed in.
pub(super) async fn start_session(state: &AppState, signing_in: SigningIn) -> AppResult<SessionResponse> {
    let SigningIn { user, email } = signing_in;
    let token = auth::create_session(&state.db, &user.id).await?;
    Ok(SessionResponse {
        user: SessionUser {
            id: user.id,
            email,
            username: user.username,
            image: crate::profile_images::public(&state.config.public_url, user.image),
        },
        token,
    })
}

/// The answer to a sign-in: the session, in a cookie and in the body.
pub(super) fn signed_in(session: SessionResponse) -> AppResult<Response> {
    let cookie = auth::session_cookie(&session.token)?;
    Ok(([(SET_COOKIE, cookie)], Json(session)).into_response())
}

/// The first server gets a Lobby room alongside #general.
async fn create_lobby(conn: &mut SqliteConnection, server_id: &str) -> sqlx::Result<()> {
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

/// Records that the user signs in through Athion, unless already recorded.
async fn link_athion_account(conn: &mut SqliteConnection, user_id: &str, email: &str) -> sqlx::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "account" (id, userId, accountId, providerId, createdAt, updatedAt)
           SELECT ?1, ?2, ?3, 'athion', ?4, ?4
           WHERE NOT EXISTS (SELECT 1 FROM "account" WHERE userId = ?2 AND providerId = 'athion')"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(email)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
pub(super) struct User {
    pub id: String,
    pub username: String,
    pub image: Option<String>,
}

pub(super) async fn find_by_email(
    conn: &mut SqliteConnection,
    email: &str,
) -> sqlx::Result<Option<User>> {
    sqlx::query_as(r#"SELECT id, username, image FROM "user" WHERE LOWER(email) = ?"#)
        .bind(email)
        .fetch_optional(conn)
        .await
}

pub(super) async fn create_user(
    conn: &mut SqliteConnection,
    email: &str,
    name: &str,
    username: &str,
) -> sqlx::Result<User> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"INSERT INTO "user" (id, name, username, email, emailVerified, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, 1, ?, ?)"#,
    )
    .bind(&id)
    .bind(name)
    .bind(username)
    .bind(email)
    .bind(&now)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(User {
        id,
        username: username.to_string(),
        image: None,
    })
}

/// Adds the user to the oldest server and returns its id and their role there. If there is none,
/// founds a "flux" server with a #general channel, which they own.
pub(super) async fn join_default_server(
    conn: &mut SqliteConnection,
    user_id: &str,
) -> sqlx::Result<(String, &'static str)> {
    let now = chrono::Utc::now().to_rfc3339();
    let oldest: Option<String> =
        sqlx::query_scalar("SELECT id FROM servers ORDER BY created_at ASC LIMIT 1")
            .fetch_optional(&mut *conn)
            .await?;

    let (server_id, role) = match oldest {
        Some(id) => (id, "member"),
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO servers (id, name, owner_id, invite_code, created_at) VALUES (?, 'flux', ?, 'none', ?)")
                .bind(&id)
                .bind(user_id)
                .bind(&now)
                .execute(&mut *conn)
                .await?;
            sqlx::query(
                "INSERT INTO channels (id, server_id, name, type, parent_id, position, created_at)
                 VALUES (?, ?, 'general', 'text', NULL, 0, ?)",
            )
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(&id)
            .bind(&now)
            .execute(&mut *conn)
            .await?;
            (id, "owner")
        }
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

/// A valid username derived from a display name: its username characters, cut
/// to length, with "-1", "-2", ... appended while taken.
pub(super) async fn unique_username(
    conn: &mut SqliteConnection,
    display_name: &str,
) -> sqlx::Result<String> {
    let mut base: String = display_name
        .chars()
        .filter(|&c| is_username_char(c))
        .take(MAX_USERNAME_LENGTH)
        .collect();
    if base.len() < MIN_USERNAME_LENGTH {
        base = format!("user-{}", random_hex(6));
    }

    if !username_taken(conn, &base).await? {
        return Ok(base);
    }
    for i in 1..100 {
        let candidate = format!("{base}-{i}");
        if candidate.len() > MAX_USERNAME_LENGTH {
            break;
        }
        if !username_taken(conn, &candidate).await? {
            return Ok(candidate);
        }
    }
    Ok(format!("user-{}", random_hex(8)))
}

async fn username_taken(conn: &mut SqliteConnection, username: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(r#"SELECT EXISTS(SELECT 1 FROM "user" WHERE username = ?)"#)
        .bind(username)
        .fetch_one(conn)
        .await
}

fn random_hex(len: usize) -> String {
    uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(len)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Connection;

    async fn db() -> SqliteConnection {
        let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::query(r#"CREATE TABLE "user" (username TEXT)"#)
            .execute(&mut conn)
            .await
            .unwrap();
        conn
    }

    #[tokio::test]
    async fn usernames_keep_only_valid_characters() {
        let mut conn = db().await;
        assert_eq!(
            unique_username(&mut conn, "Jane Doe!").await.unwrap(),
            "JaneDoe"
        );
        assert_eq!(
            unique_username(&mut conn, "ab_c-d").await.unwrap(),
            "ab_c-d"
        );
    }

    #[tokio::test]
    async fn long_non_ascii_names_do_not_panic() {
        let mut conn = db().await;
        let name = "張".repeat(40) + &"x".repeat(40);
        let username = unique_username(&mut conn, &name).await.unwrap();
        assert_eq!(username, "x".repeat(MAX_USERNAME_LENGTH));
        assert!(crate::validation::validate_username(&username).is_ok());

        let fallback = unique_username(&mut conn, "張三").await.unwrap();
        assert!(fallback.starts_with("user-"), "{fallback}");
    }

    #[tokio::test]
    async fn taken_usernames_get_a_numeric_suffix() {
        let mut conn = db().await;
        sqlx::query(r#"INSERT INTO "user" VALUES ('jane'), ('jane-1')"#)
            .execute(&mut conn)
            .await
            .unwrap();
        assert_eq!(unique_username(&mut conn, "jane").await.unwrap(), "jane-2");
    }
}
