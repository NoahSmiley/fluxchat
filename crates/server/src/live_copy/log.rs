//! Main's side: the log of which rows changed, kept by triggers so that no write can be forgotten,
//! and the answers made from it. The log says only which row. Its content is read as it is when a
//! copy asks, which makes applying a change twice harmless, and copying a whole table while people
//! write to it safe: whatever changed meanwhile is in the log after the point it began at.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use futures::TryStreamExt;
use sqlx::{SqliteConnection, SqlitePool};

use super::{bind_all, copied, read_row, Answer, Ask, Cell, Change, Copied, Copies, Page, PageAsk, Position, Table, ANSWER_BYTES, HOLD};
use crate::error::{AppError, AppResult};

/// How soon a change is noticed.
const LOOK_EVERY: Duration = Duration::from_millis(200);
/// Notes read for one answer, and rows for one page.
const NOTES: i64 = 1_000;
const ROWS: i64 = 2_000;
/// Notes kept. A copy further behind takes everything anew.
const KEPT: i64 = 200_000;

/// Readies the database for what this server is now, before anything writes to it: `logging` when it
/// is main and has others to tell. A log that went on without a gap stays; any other starts over,
/// and with it every copy.
pub async fn prepare(db: &SqlitePool, is_main: bool, logging: bool) -> sqlx::Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let wanted = if logging { triggers(&copied(&mut tx).await?.tables) } else { Vec::new() };
    let there: Vec<(String, String)> =
        sqlx::query_as("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'copy_*' ORDER BY name")
            .fetch_all(&mut *tx)
            .await?;
    let has_notes: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM copy_log)").fetch_one(&mut *tx).await?;
    if there != wanted || has_notes != logging {
        for (name, _) in &there {
            sqlx::query(&format!("DROP TRIGGER \"{name}\"")).execute(&mut *tx).await?;
        }
        for (_, sql) in &wanted {
            sqlx::query(sql).execute(&mut *tx).await?;
        }
        sqlx::query("DELETE FROM copy_log").execute(&mut *tx).await?;
        if logging {
            // So there is always a last note.
            sqlx::query("INSERT INTO copy_log (tbl, key) VALUES ('', '[]')").execute(&mut *tx).await?;
        }
    }
    if is_main {
        // From here on it goes its own way: should it become a copy again, it starts over.
        sqlx::query("DELETE FROM copy_position").execute(&mut *tx).await?;
    }
    tx.commit().await
}

/// Each table's triggers, by name.
fn triggers(tables: &[Table]) -> Vec<(String, String)> {
    let mut all = Vec::new();
    for table in tables {
        let name = &table.name;
        let key = |row: &str| {
            let columns: Vec<String> = table.key.iter().map(|c| format!("{row}.\"{c}\"")).collect();
            format!("json_array({})", columns.join(", "))
        };
        let (old, new) = (key("OLD"), key("NEW"));
        let note = |key: &str| format!("INSERT INTO copy_log (tbl, key) SELECT '{name}', {key}");
        for (event, notes) in [
            ("insert", format!("{};", note(&new))),
            ("update", format!("{} WHERE {old} <> {new}; {};", note(&old), note(&new))),
            ("delete", format!("{};", note(&old))),
        ] {
            let trigger = format!("copy_{name}_{event}");
            let sql = format!("CREATE TRIGGER \"{trigger}\" AFTER {} ON \"{name}\" BEGIN {notes} END", event.to_uppercase());
            all.push((trigger, sql));
        }
    }
    all.sort();
    all
}

/// Keeps the log from growing for ever.
pub fn spawn_pruner(db: SqlitePool) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(3600));
        loop {
            every.tick().await;
            if let Err(e) = prune(&db, KEPT).await {
                tracing::warn!("Pruning the copies' log: {e}");
            }
        }
    });
}

pub async fn prune(db: &SqlitePool, kept: i64) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM copy_log WHERE seq <= (SELECT MAX(seq) FROM copy_log) - MAX(?, 1)")
        .bind(kept)
        .execute(db)
        .await
        .map(|_| ())
}

fn same_shape<'a>(copies: &Copies, id: &str, ours: &'a Copied, theirs: &str) -> AppResult<&'a [Table]> {
    let same = ours.shape == theirs;
    copies.note(id, |heard| heard.other_version = !same);
    if same {
        Ok(&ours.tables)
    } else {
        Err(AppError::new(StatusCode::CONFLICT, "Main's database is laid out differently. Both must run the same version of Flux, and the log of neither may say that a schema upgrade failed"))
    }
}

/// What changed since the copy `id` last heard, waiting for it up to [`HOLD`].
pub async fn changes(db: &SqlitePool, copies: &Copies, id: &str, ask: Ask) -> AppResult<Answer> {
    let tables = same_shape(copies, id, copies.copied(db).await?, &ask.shape)?;
    let tell_files = copies.told_of_files(id, &ask.files);
    let until = Instant::now() + HOLD;
    loop {
        // One transaction: every row is as it was at the same moment.
        let mut tx = db.begin().await?;
        let last: Option<Position> = sqlx::query_as("SELECT seq, mark FROM copy_log ORDER BY seq DESC LIMIT 1").fetch_optional(&mut *tx).await?;
        let last = last.ok_or_else(|| AppError::new(StatusCode::SERVICE_UNAVAILABLE, "Main keeps no log of changes"))?;
        let Some(from) = &ask.from else {
            return Ok(Answer::StartOver { at: last });
        };
        if *from == last {
            drop(tx);
            copies.note(id, |heard| heard.current = heard.at);
            if tell_files || Instant::now() >= until {
                return Ok(Answer::Changes { changed: Vec::new(), at: last, tell_files });
            }
            tokio::time::sleep(LOOK_EVERY).await;
            continue;
        }
        let mark: Option<String> = sqlx::query_scalar("SELECT mark FROM copy_log WHERE seq = ?").bind(from.seq).fetch_optional(&mut *tx).await?;
        if mark.as_ref() != Some(&from.mark) {
            return Ok(Answer::StartOver { at: last });
        }
        let (changed, at) = read_changes(&mut tx, tables, from).await?;
        return Ok(Answer::Changes { changed, at, tell_files });
    }
}

async fn read_changes(db: &mut SqliteConnection, tables: &[Table], from: &Position) -> AppResult<(Vec<Change>, Position)> {
    let notes: Vec<(i64, String, String, String)> =
        sqlx::query_as("SELECT seq, mark, tbl, key FROM copy_log WHERE seq > ? ORDER BY seq LIMIT ?")
            .bind(from.seq)
            .bind(NOTES)
            .fetch_all(&mut *db)
            .await?;
    let (mut changed, mut at, mut size, mut seen) = (Vec::new(), from.clone(), 0, HashSet::new());
    for (seq, mark, name, key) in notes {
        at = Position { seq, mark };
        let Some(table) = tables.iter().find(|t| t.name == name) else {
            continue;
        };
        if !seen.insert((name.clone(), key.clone())) {
            continue;
        }
        let key: Vec<Cell> = serde_json::from_str(&key)?;
        let sql = format!("SELECT {} FROM \"{name}\" WHERE {}", table.columns_sql(), table.by_key());
        let row = bind_all(sqlx::query(&sql), &key)?.fetch_optional(&mut *db).await?;
        let row = row.map(|row| read_row(&row, 0, table)).transpose()?;
        size += row.iter().flatten().map(Cell::size).sum::<usize>();
        changed.push(Change { table: name, key, row });
        if size > ANSWER_BYTES {
            break;
        }
    }
    Ok((changed, at))
}

/// A stretch of a table, for a copy that takes everything.
pub async fn page(db: &SqlitePool, copies: &Copies, id: &str, ask: &PageAsk) -> AppResult<Page> {
    let tables = same_shape(copies, id, copies.copied(db).await?, &ask.shape)?;
    let table = tables.iter().find(|t| t.name == ask.table).ok_or_else(|| AppError::bad_request("No such table"))?;
    let sql = format!("SELECT rowid, {} FROM \"{}\" WHERE rowid > ? ORDER BY rowid LIMIT ?", table.columns_sql(), table.name);
    let mut found = sqlx::query(&sql).bind(ask.after.unwrap_or(i64::MIN)).bind(ROWS).fetch(db);
    let (mut rows, mut size, mut last) = (Vec::new(), 0, None);
    while let Some(row) = found.try_next().await? {
        let cells = read_row(&row, 1, table)?;
        size += cells.iter().map(Cell::size).sum::<usize>();
        rows.push(cells);
        last = Some(sqlx::Row::try_get::<i64, _>(&row, 0)?);
        if size > ANSWER_BYTES {
            break;
        }
    }
    // The page after the last is empty, which ends it.
    Ok(Page { rows, next: last })
}
