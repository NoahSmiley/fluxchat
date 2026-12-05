use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions};
use std::path::Path;

/// Changes made after their table first shipped, applied in order to bring older
/// databases up to date. A fresh database already has these columns from
/// schema.sql, so its ALTERs fail with "duplicate column name"; that is how
/// these stay idempotent. Dropped tables use `DROP TABLE IF EXISTS`, which is
/// idempotent by itself, and a dropped column fails with "no such column" once
/// it is gone.
const UPGRADES: &[&str] = &[
    r#"ALTER TABLE "user" ADD COLUMN public_key TEXT"#,
    r#"ALTER TABLE "user" ADD COLUMN banner_css TEXT"#,
    r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_account_user_provider ON "account"(userId, providerId)"#,
    r#"ALTER TABLE "session_queue" ADD COLUMN source TEXT NOT NULL DEFAULT 'spotify'"#,
    r#"ALTER TABLE "memberships" ADD COLUMN role_updated_at TEXT"#,
    r#"ALTER TABLE "channels" ADD COLUMN parent_id TEXT REFERENCES "channels"(id) ON DELETE CASCADE"#,
    r#"ALTER TABLE "channels" ADD COLUMN position INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "user" ADD COLUMN status TEXT NOT NULL DEFAULT 'online'"#,
    r#"ALTER TABLE "channels" ADD COLUMN is_room INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "channels" ADD COLUMN creator_id TEXT"#,
    r#"ALTER TABLE "channels" ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "user" ADD COLUMN intro_sound_attachment_id TEXT"#,
    r#"ALTER TABLE "user" ADD COLUMN exit_sound_attachment_id TEXT"#,
    r#"ALTER TABLE "messages" ADD COLUMN embeds TEXT"#,
    r#"ALTER TABLE "messages" ADD COLUMN suppress_embeds INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "link_previews" ADD COLUMN data TEXT"#,
    // The per-server voice key, replaced by MLS for calls (docs/E2EE.md). No
    // table references it, so dropping it cannot trip a foreign key.
    r#"DROP TABLE IF EXISTS "server_keys""#,
    // The roadmap, the image gallery and the email allow-list, whose routes
    // and screens are gone. The gallery's images and subscriptions go before
    // the sets they reference.
    r#"DROP TABLE IF EXISTS "roadmap_items""#,
    r#"DROP TABLE IF EXISTS "gallery_set_images""#,
    r#"DROP TABLE IF EXISTS "gallery_subscriptions""#,
    r#"DROP TABLE IF EXISTS "gallery_sets""#,
    r#"DROP TABLE IF EXISTS "email_whitelist""#,
    // Avatar ring styles and the Steam ID, which no client shows or sets
    // (docs/DESIGN.md, "Removed").
    r#"ALTER TABLE "user" DROP COLUMN ring_style"#,
    r#"ALTER TABLE "user" DROP COLUMN ring_spin"#,
    r#"ALTER TABLE "user" DROP COLUMN ring_pattern_seed"#,
    r#"ALTER TABLE "user" DROP COLUMN steam_id"#,
    // The seed of the old preset "doppler" headers, which no account had left
    // when they were removed: headers are uploaded images now.
    r#"ALTER TABLE "user" DROP COLUMN banner_pattern_seed"#,
    // Server search by sender and by date (also in schema.sql). Built once, at
    // the first start with them: about 0.6 s at 500,000 messages.
    r#"CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, created_at)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(created_at)"#,
    // The emoji list in upload order without a sort (also in schema.sql).
    r#"CREATE INDEX IF NOT EXISTS idx_custom_emojis_server_time ON custom_emojis(server_id, created_at)"#,
];

/// Opens (creating if needed) the database at `path` and brings its schema up to date.
pub async fn connect(path: &str) -> sqlx::Result<SqlitePool> {
    if let Some(parent) = Path::new(path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Connection options apply to every connection the pool opens; a PRAGMA run
    // through the pool would reach only one of them.
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal);
    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect_with(options)
        .await?;
    migrate(&pool).await?;
    Ok(pool)
}

pub async fn migrate(pool: &SqlitePool) -> sqlx::Result<()> {
    let statements = include_str!("schema.sql")
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty());
    for statement in statements {
        sqlx::query(statement).execute(pool).await?;
    }

    for statement in UPGRADES {
        match sqlx::query(statement).execute(pool).await {
            Err(sqlx::Error::Database(e)) if already_applied(statement, e.message()) => {}
            // Startup has always tolerated a failed upgrade; keep doing so, but say so.
            Err(e) => tracing::warn!("schema upgrade failed ({statement}): {e}"),
            Ok(_) => {}
        }
    }
    Ok(())
}

/// Whether an upgrade failed only because the database already has it: the
/// column it adds is there, or the column it drops is gone.
fn already_applied(statement: &str, error: &str) -> bool {
    error.starts_with("duplicate column name")
        || (statement.contains(" DROP COLUMN ") && error.starts_with("no such column"))
}
