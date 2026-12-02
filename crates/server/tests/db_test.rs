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

    let index_columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_index_info('idx_account_user_provider')")
            .fetch_all(&legacy)
            .await
            .unwrap();
    assert_eq!(index_columns, ["userId", "providerId"]);
}
