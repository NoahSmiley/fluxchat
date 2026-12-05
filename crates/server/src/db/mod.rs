use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions};
use std::path::Path;

/// Changes made after their table first shipped, applied in order to bring older
/// databases up to date. A fresh database already has these columns from
/// schema.sql, so its ALTERs fail with "duplicate column name"; that is how
/// these stay idempotent. Dropped tables use `DROP TABLE IF EXISTS`, which is
/// idempotent by itself.
const UPGRADES: &[&str] = &[
    r#"ALTER TABLE "user" ADD COLUMN public_key TEXT"#,
    r#"ALTER TABLE "user" ADD COLUMN ring_style TEXT NOT NULL DEFAULT 'default'"#,
    r#"ALTER TABLE "user" ADD COLUMN ring_spin INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "user" ADD COLUMN ring_pattern_seed INTEGER"#,
    r#"ALTER TABLE "user" ADD COLUMN banner_css TEXT"#,
    r#"ALTER TABLE "user" ADD COLUMN banner_pattern_seed INTEGER"#,
    r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_account_user_provider ON "account"(userId, providerId)"#,
    r#"ALTER TABLE "session_queue" ADD COLUMN source TEXT NOT NULL DEFAULT 'spotify'"#,
    r#"ALTER TABLE "memberships" ADD COLUMN role_updated_at TEXT"#,
    r#"ALTER TABLE "user" ADD COLUMN steam_id TEXT"#,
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
            Err(sqlx::Error::Database(e)) if e.message().starts_with("duplicate column name") => {}
            // Startup has always tolerated a failed upgrade; keep doing so, but say so.
            Err(e) => tracing::warn!("schema upgrade failed ({statement}): {e}"),
            Ok(_) => {}
        }
    }
    Ok(())
}
