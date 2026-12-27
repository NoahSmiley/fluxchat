use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions};
use sqlx::SqliteConnection;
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
    // DM keys: who wrote each backup version, and which computer each session is.
    r#"ALTER TABLE "dm_key_backups" ADD COLUMN writer TEXT"#,
    r#"ALTER TABLE "dm_key_backups" ADD COLUMN signature TEXT"#,
    r#"ALTER TABLE "session" ADD COLUMN dm_device_id TEXT"#,
    // What the next key backup write must show it holds.
    r#"ALTER TABLE "dm_key_backups" ADD COLUMN write_verifier TEXT"#,
    // Each computer's signing key, which a session must prove it holds to say it is that computer.
    r#"ALTER TABLE "dm_devices" ADD COLUMN signing_key TEXT"#,
    // DMs that an old app sent after its account set up its DM keys.
    r#"ALTER TABLE "dm_messages" ADD COLUMN from_old_app INTEGER NOT NULL DEFAULT 0"#,
    // Image attachments' sizes (routes::files): earlier uploads get theirs at startup.
    r#"ALTER TABLE "attachments" ADD COLUMN width INTEGER"#,
    r#"ALTER TABLE "attachments" ADD COLUMN height INTEGER"#,
    // Pins (ws::handler::pins). The index lists a channel's pins, newest first, and counts them
    // against the limit; it holds only pinned messages.
    r#"ALTER TABLE "messages" ADD COLUMN pinned_at TEXT"#,
    r#"ALTER TABLE "messages" ADD COLUMN pinned_by TEXT REFERENCES "user"(id)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages(channel_id, pinned_at) WHERE pinned_at IS NOT NULL"#,
    // Forwarding (ws::handler::forward): the original's snapshot.
    r#"ALTER TABLE "messages" ADD COLUMN forward TEXT"#,
    // Spotify's listening sessions and the linked accounts' tokens, replaced by room music
    // (crate::music). The queue goes before the sessions it references; the account table
    // stays for the links of the sign-in before accounts were Flux's own. Repeating the delete finds nothing.
    r#"DROP TABLE IF EXISTS "session_queue""#,
    r#"DROP TABLE IF EXISTS "listening_sessions""#,
    // Server mute and deafen (crate::voice_moderation).
    r#"ALTER TABLE "memberships" ADD COLUMN voice_muted INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "memberships" ADD COLUMN voice_deafened INTEGER NOT NULL DEFAULT 0"#,
    r#"DELETE FROM "account" WHERE providerId = 'spotify'"#,
    // Threads: cleaning up old ones on their own (threads::clean_up), on unless an admin says not.
    r#"ALTER TABLE "servers" ADD COLUMN thread_cleanup INTEGER NOT NULL DEFAULT 1"#,
    // The badge each phone was last given (crate::push).
    r#"ALTER TABLE "push_devices" ADD COLUMN badge INTEGER"#,
    // The DM vault's epoch (crate::accounts).
    r#"ALTER TABLE "user" ADD COLUMN vault_epoch INTEGER NOT NULL DEFAULT 0"#,
    // Sessions that proved the password (routes::auth::password), and which session claimed
    // each new computer id, proven or not (routes::keys, touch_device).
    r#"ALTER TABLE "session" ADD COLUMN password_proven INTEGER NOT NULL DEFAULT 0"#,
    r#"ALTER TABLE "dm_device_claims" ADD COLUMN session_id TEXT"#,
    r#"ALTER TABLE "dm_device_claims" ADD COLUMN proven INTEGER NOT NULL DEFAULT 0"#,
    // Per-server nicknames (routes::servers::set_nickname).
    r#"ALTER TABLE "memberships" ADD COLUMN nickname TEXT"#,
    // Several voice servers (crate::voice_servers): the community's default, a channel's own
    // choice, and where its latest call was placed.
    r#"ALTER TABLE "servers" ADD COLUMN voice_server TEXT"#,
    r#"ALTER TABLE "channels" ADD COLUMN voice_server TEXT"#,
    r#"ALTER TABLE "channels" ADD COLUMN voice_on TEXT"#,
    // Several servers' music (crate::music::remote): the community's default, a channel's own.
    r#"ALTER TABLE "servers" ADD COLUMN music_server TEXT"#,
    r#"ALTER TABLE "channels" ADD COLUMN music_server TEXT"#,
    // Which server sends the uploads people open (routes::files::servers).
    r#"ALTER TABLE "servers" ADD COLUMN file_server TEXT"#,
    // Signing in takes a username however its letters are cased (accounts::find_login), so two may
    // not differ only there. A database that already has such a pair keeps it, with a warning.
    r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_user_username_any_case ON "user"(LOWER(username))"#,
];

/// One-time repairs of existing data, applied in order after UPGRADES. Unlike those they are not
/// idempotent by failing, and some are too slow to repeat at every start, so `PRAGMA
/// user_version` counts the ones a database has had: each runs once (over nothing, in a new
/// database). Append only.
pub(crate) const REPAIRS: &[&str] = &[
    // Deleted channels left their messages in the search index, which no foreign key reaches
    // (delete_channel now removes them). Search never showed them, but they took space and
    // time. About a second at 500,000 messages.
    "DELETE FROM messages_fts WHERE message_id NOT IN (SELECT id FROM messages)",
    // Each user's DM public key was one value, replaced by every upload. Keep the one each user
    // has into the key history (dm_public_keys), which records every upload from here on.
    r#"INSERT OR IGNORE INTO dm_public_keys (user_id, public_key, first_seen, last_seen)
       SELECT id, public_key, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       FROM "user" WHERE public_key IS NOT NULL AND public_key != ''"#,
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

    let done: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await?;
    for (number, repair) in REPAIRS
        .iter()
        .enumerate()
        .skip(usize::try_from(done).unwrap_or(0))
    {
        // The repair and its count commit together: a failed one runs again at the next start.
        let mut tx = pool.begin().await?;
        let fixed = sqlx::query(repair).execute(&mut *tx).await?.rows_affected();
        sqlx::query(&format!("PRAGMA user_version = {}", number + 1))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        tracing::info!("Data repair {} ({repair}): {fixed} rows", number + 1);
    }
    Ok(())
}

/// Deletes a channel with what it holds: the channels under it (a category's) and the messages
/// of each go by cascade. Their rows in the search index, which no foreign key reaches, go in the
/// same transaction. Finding those reads the whole index (half a second at 500,000 messages), so
/// it is skipped for channels without messages, as rooms almost always are.
pub async fn delete_channel(pool: &SqlitePool, channel_id: &str) -> sqlx::Result<()> {
    const DOOMED: &str = "WITH RECURSIVE doomed(id) AS (
        SELECT ?1 UNION SELECT c.id FROM channels c JOIN doomed ON c.parent_id = doomed.id
    )";
    // Immediate: the check and the deletes see the same messages, and a reading transaction
    // can't fail to start writing.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let has_messages: bool = sqlx::query_scalar(&format!(
        "{DOOMED} SELECT EXISTS(SELECT 1 FROM messages WHERE channel_id IN (SELECT id FROM doomed))"
    ))
    .bind(channel_id)
    .fetch_one(&mut *tx)
    .await?;
    if has_messages {
        sqlx::query(&format!(
            "{DOOMED} DELETE FROM messages_fts WHERE message_id IN
                (SELECT id FROM messages WHERE channel_id IN (SELECT id FROM doomed))"
        ))
        .bind(channel_id)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("DELETE FROM channels WHERE id = ?")
        .bind(channel_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

/// Removes a message from the search index. FTS5 finds rows quickly only through MATCH or the
/// rowid, so `WHERE message_id = ?` alone reads every indexed message (about 50 ms at 500,000
/// messages, with the write lock held). Matching the id as a phrase in its own column finds the
/// row through the index, and the equality keeps exactly that row.
pub async fn unindex_message(conn: &mut SqliteConnection, message_id: &str) -> sqlx::Result<()> {
    let query = match id_phrase(message_id) {
        Some(phrase) => {
            sqlx::query("DELETE FROM messages_fts WHERE messages_fts MATCH ? AND message_id = ?")
                .bind(phrase)
        }
        None => sqlx::query("DELETE FROM messages_fts WHERE message_id = ?"),
    };
    query.bind(message_id).execute(conn).await?;
    Ok(())
}

/// An FTS5 query for `id` as a phrase in the message_id column, or `None` when the id has no
/// word characters for the index to hold.
fn id_phrase(id: &str) -> Option<String> {
    id.chars()
        .any(char::is_alphanumeric)
        .then(|| format!("message_id:\"{}\"", id.replace('"', "\"\"")))
}

/// Whether an upgrade failed only because the database already has it: the
/// column it adds is there, or the column it drops is gone.
fn already_applied(statement: &str, error: &str) -> bool {
    error.starts_with("duplicate column name")
        || (statement.contains(" DROP COLUMN ") && error.starts_with("no such column"))
}

#[cfg(test)]
mod tests {
    use super::id_phrase;

    #[test]
    fn id_phrase_quotes_the_id_for_its_column() {
        assert_eq!(
            id_phrase("6f1c2a3b-4e5d").as_deref(),
            Some(r#"message_id:"6f1c2a3b-4e5d""#)
        );
        assert_eq!(id_phrase(r#"a"b"#).as_deref(), Some(r#"message_id:"a""b""#));
        assert_eq!(id_phrase("--"), None);
    }
}
