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
