use std::collections::{BTreeMap, BTreeSet};

use flux_server::db;
use sqlx::sqlite::{SqlitePool, SqlitePoolOptions};

async fn empty_db() -> SqlitePool {
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap()
}

/// Table name to column names, for every table in the database.
async fn columns(pool: &SqlitePool) -> BTreeMap<String, BTreeSet<String>> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_all(pool)
    .await
    .unwrap();

    let mut out = BTreeMap::new();
    for table in tables {
        let names: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info(?)")
            .bind(&table)
            .fetch_all(pool)
            .await
            .unwrap();
        out.insert(table, names.into_iter().collect());
    }
    out
}

/// Index name to its columns, for every index the schema makes (not SQLite's own).
async fn indexes(pool: &SqlitePool) -> BTreeMap<String, Vec<String>> {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_all(pool)
    .await
    .unwrap();

    let mut out = BTreeMap::new();
    for name in names {
        let columns: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
                .bind(&name)
                .fetch_all(pool)
                .await
                .unwrap();
        out.insert(name, columns);
    }
    out
}

#[tokio::test]
async fn every_pooled_connection_enforces_foreign_keys() {
    let path = std::env::temp_dir().join(format!("flux-db-test-{}.db", uuid::Uuid::new_v4()));
    let pool = db::connect(path.to_str().unwrap()).await.unwrap();

    // Hold every connection at once so each one in the pool is checked.
    let mut connections = Vec::new();
    for _ in 0..pool.options().get_max_connections() {
        connections.push(pool.acquire().await.unwrap());
    }
    for conn in &mut connections {
        let enabled: bool = sqlx::query_scalar("PRAGMA foreign_keys")
            .fetch_one(&mut **conn)
            .await
            .unwrap();
        assert!(enabled);
        let orphan = sqlx::query(
            "INSERT INTO memberships (user_id, server_id, role, joined_at) VALUES ('nobody', 'nowhere', 'member', '')",
        )
        .execute(&mut **conn)
        .await;
        assert!(orphan.is_err(), "foreign key violation was accepted");
    }

    drop(connections);
    pool.close().await;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
}

#[tokio::test]
async fn migrate_is_idempotent() {
    let pool = empty_db().await;
    db::migrate(&pool).await.unwrap();
    let before = columns(&pool).await;
    db::migrate(&pool).await.unwrap();
    assert_eq!(columns(&pool).await, before);
}

/// Search index rows of messages that are gone, as deleted channels used to leave, are cleared
/// when an older database is opened, once: the next start leaves the index alone.
#[tokio::test]
async fn opening_an_older_database_clears_orphaned_search_rows_once() {
    let pool = empty_db().await;
    db::migrate(&pool).await.unwrap();
    for statement in [
        r#"INSERT INTO "user" (id, name, username, email, createdAt, updatedAt)
           VALUES ('u1', 'U', 'u', 'u@example.com', '', '')"#,
        r#"INSERT INTO "servers" (id, name, owner_id, invite_code, created_at)
           VALUES ('s1', 'flux', 'u1', 'code', '')"#,
        r#"INSERT INTO "channels" (id, server_id, name, type, created_at)
           VALUES ('c1', 's1', 'general', 'text', '')"#,
        r#"INSERT INTO "messages" (id, channel_id, sender_id, content, created_at)
           VALUES ('m1', 'c1', 'u1', 'still here', '')"#,
        "INSERT INTO messages_fts (message_id, plaintext) VALUES ('m1', 'still here')",
        "INSERT INTO messages_fts (message_id, plaintext) VALUES ('m0', 'deleted with its channel')",
        // A database from before the repair.
        "PRAGMA user_version = 0",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    let indexed = || async {
        sqlx::query_scalar::<_, String>("SELECT message_id FROM messages_fts ORDER BY message_id")
            .fetch_all(&pool)
            .await
            .unwrap()
    };

    db::migrate(&pool).await.unwrap();
    assert_eq!(indexed().await, ["m1"]);

    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('m2', 'later')")
        .execute(&pool)
        .await
        .unwrap();
    db::migrate(&pool).await.unwrap();
    assert_eq!(indexed().await, ["m1", "m2"]);
}

#[tokio::test]
async fn upgraded_legacy_database_matches_a_fresh_one() {
    let fresh = empty_db().await;
    db::migrate(&fresh).await.unwrap();

    let legacy = empty_db().await;
    for statement in include_str!("fixtures/legacy_schema.sql").split(';') {
        if !statement.trim().is_empty() {
            sqlx::query(statement).execute(&legacy).await.unwrap();
        }
    }
    db::migrate(&legacy).await.unwrap();

    assert_eq!(columns(&legacy).await, columns(&fresh).await);

    let upgraded = indexes(&legacy).await;
    assert_eq!(upgraded, indexes(&fresh).await);
    assert_eq!(upgraded["idx_account_user_provider"], ["userId", "providerId"]);
    // Server search by sender and by date.
    assert_eq!(upgraded["idx_messages_sender_time"], ["sender_id", "created_at"]);
    assert_eq!(upgraded["idx_messages_time"], ["created_at"]);
    // The emoji list in upload order.
    assert_eq!(upgraded["idx_custom_emojis_server_time"], ["server_id", "created_at"]);
}

/// Tables and columns that older databases still have, with data in them,
/// though nothing uses them any more: the per-server voice key from before
/// calls used MLS, the roadmap, image gallery and email allow-list, and the
/// users' ring styles and Steam ID. Opening such a database the way the server
/// does drops them and keeps everything else.
#[tokio::test]
async fn opening_an_older_database_drops_what_nothing_uses() {
    const DROPPED_COLUMNS: [&str; 4] = ["ring_style", "ring_spin", "ring_pattern_seed", "steam_id"];
    const DROPPED: [&str; 6] = [
        "server_keys",
        "roadmap_items",
        "gallery_sets",
        "gallery_set_images",
        "gallery_subscriptions",
        "email_whitelist",
    ];
    let path = std::env::temp_dir().join(format!("flux-db-test-{}.db", uuid::Uuid::new_v4()));
    let path = path.to_str().unwrap();

    let pool = db::connect(path).await.unwrap();
    for statement in [
        r#"CREATE TABLE "server_keys" (
            server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
            encrypted_key TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (server_id, user_id)
        )"#,
        r#"CREATE TABLE "roadmap_items" (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            created_by TEXT NOT NULL REFERENCES "user"(id)
        )"#,
        r#"CREATE TABLE "gallery_sets" (
            id TEXT PRIMARY KEY,
            creator_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
            cover_attachment_id TEXT REFERENCES "attachments"(id) ON DELETE SET NULL
        )"#,
        r#"CREATE TABLE "gallery_set_images" (
            id TEXT PRIMARY KEY,
            set_id TEXT NOT NULL REFERENCES "gallery_sets"(id) ON DELETE CASCADE,
            attachment_id TEXT NOT NULL REFERENCES "attachments"(id) ON DELETE CASCADE
        )"#,
        r#"CREATE TABLE "gallery_subscriptions" (
            user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
            set_id TEXT NOT NULL REFERENCES "gallery_sets"(id) ON DELETE CASCADE,
            PRIMARY KEY (user_id, set_id)
        )"#,
        r#"CREATE TABLE "email_whitelist" (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            added_by TEXT NOT NULL REFERENCES "user"(id)
        )"#,
        r#"ALTER TABLE "user" ADD COLUMN ring_style TEXT NOT NULL DEFAULT 'default'"#,
        r#"ALTER TABLE "user" ADD COLUMN ring_spin INTEGER NOT NULL DEFAULT 0"#,
        r#"ALTER TABLE "user" ADD COLUMN ring_pattern_seed INTEGER"#,
        r#"ALTER TABLE "user" ADD COLUMN steam_id TEXT"#,
        r#"INSERT INTO "user" (id, name, username, email, createdAt, updatedAt,
                               ring_style, ring_spin, ring_pattern_seed, steam_id)
           VALUES ('u1', 'U', 'u', 'u@example.com', '', '', 'pulse', 1, 42, '7656')"#,
        r#"INSERT INTO "servers" (id, name, owner_id, invite_code, created_at)
           VALUES ('s1', 'flux', 'u1', 'code', '')"#,
        r#"INSERT INTO "attachments" (id, uploader_id, filename, content_type, size, created_at)
           VALUES ('a1', 'u1', 'cat.png', 'image/png', 1, '')"#,
        "INSERT INTO server_keys VALUES ('s1', 'u1', 'wrapped', 'u1', '')",
        "INSERT INTO roadmap_items VALUES ('r1', 's1', 'Ship it', 'u1')",
        "INSERT INTO gallery_sets VALUES ('g1', 'u1', 'a1')",
        "INSERT INTO gallery_set_images VALUES ('i1', 'g1', 'a1')",
        "INSERT INTO gallery_subscriptions VALUES ('u1', 'g1')",
        "INSERT INTO email_whitelist VALUES ('w1', 'friend@example.com', 'u1')",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    pool.close().await;

    let pool = db::connect(path).await.unwrap();
    let tables = columns(&pool).await;
    for table in DROPPED {
        assert!(!tables.contains_key(table), "{table} is still there");
    }
    for column in DROPPED_COLUMNS {
        assert!(!tables["user"].contains(column), "user.{column} is still there");
    }
    for table in ["user", "servers", "attachments"] {
        let rows: i64 = sqlx::query_scalar(&format!(r#"SELECT COUNT(*) FROM "{table}""#))
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, 1, "{table} lost its row");
    }

    pool.close().await;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{path}{suffix}"));
    }
}

/// Spotify's listening sessions and the linked accounts' tokens go when an older database is
/// opened; Athion's links in the same table stay, and opening it again changes nothing.
#[tokio::test]
async fn opening_an_older_database_drops_spotify_sessions_and_tokens() {
    let pool = empty_db().await;
    for statement in include_str!("fixtures/legacy_schema.sql").split(';') {
        if !statement.trim().is_empty() {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
    }
    for statement in [
        r#"INSERT INTO "user" (id, name, username, email, createdAt, updatedAt)
           VALUES ('u1', 'U', 'u', 'u@example.com', '', '')"#,
        r#"INSERT INTO "account" (id, userId, accountId, providerId, accessToken, refreshToken, createdAt, updatedAt)
           VALUES ('a1', 'u1', 'noah', 'spotify', 'access', 'refresh', '', '')"#,
        r#"INSERT INTO "account" (id, userId, accountId, providerId, createdAt, updatedAt)
           VALUES ('a2', 'u1', 'athion-id', 'athion', '', '')"#,
        r#"INSERT INTO "listening_sessions" (id, voice_channel_id, host_user_id, created_at, updated_at)
           VALUES ('ls', 'v1', 'u1', '', '')"#,
        r#"INSERT INTO "session_queue" (id, session_id, track_uri, track_name, track_artist,
                                        track_duration_ms, added_by_user_id, position, created_at)
           VALUES ('q', 'ls', 'spotify:track:1', 'T', 'A', 1, 'u1', 0, '')"#,
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }

    for _ in 0..2 {
        db::migrate(&pool).await.unwrap();
        let tables = columns(&pool).await;
        assert!(!tables.contains_key("listening_sessions"));
        assert!(!tables.contains_key("session_queue"));
        assert!(tables.contains_key("music_rooms"));
        let providers: Vec<String> = sqlx::query_scalar(r#"SELECT providerId FROM "account""#)
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(providers, ["athion"]);
    }
}
