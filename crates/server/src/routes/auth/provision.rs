//! Local accounts for people signing in for the first time.

use flux_shared::constants::{MAX_USERNAME_LENGTH, MIN_USERNAME_LENGTH};
use flux_shared::validation::is_username_char;
use sqlx::SqliteConnection;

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

/// The server a new user was added to.
pub(super) enum DefaultServer {
    Joined(String),
    /// No server existed yet, so the user now owns a new one.
    Founded(String),
}

impl DefaultServer {
    pub fn id(&self) -> &str {
        match self {
            Self::Joined(id) | Self::Founded(id) => id,
        }
    }

    pub fn role(&self) -> &'static str {
        match self {
            Self::Joined(_) => "member",
            Self::Founded(_) => "owner",
        }
    }
}

/// Adds the user to the oldest server. If there is none, founds a "flux" server
/// with a #general channel.
pub(super) async fn join_default_server(
    conn: &mut SqliteConnection,
    user_id: &str,
) -> sqlx::Result<DefaultServer> {
    let now = chrono::Utc::now().to_rfc3339();
    let oldest: Option<String> =
        sqlx::query_scalar("SELECT id FROM servers ORDER BY created_at ASC LIMIT 1")
            .fetch_optional(&mut *conn)
            .await?;

    let server = match oldest {
        Some(id) => DefaultServer::Joined(id),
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
            DefaultServer::Founded(id)
        }
    };

    sqlx::query(
        "INSERT OR IGNORE INTO memberships (user_id, server_id, role, joined_at, role_updated_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(server.id())
    .bind(server.role())
    .bind(&now)
    .bind(&now)
    .execute(&mut *conn)
    .await?;
    Ok(server)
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
        assert!(flux_shared::validation::validate_username(&username).is_ok());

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
