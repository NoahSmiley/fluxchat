//! The live copy of main's database and uploads that every other server keeps
//! (docs/ARCHITECTURE.md, "The live copy"), so that any of them can be made main.
//!
//! On main, triggers note which rows change ([`log`]). A copy asks for them in a request main holds
//! until there are any ([`follow`]), writes them into its own database, and then fetches the uploads
//! it lacks ([`files`]). Its own database is the copy: a server that isn't main writes nothing else
//! there, apart from what [`NOT_COPIED`] names.

pub mod files;
pub mod follow;
pub mod log;

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteArguments, SqlitePoolOptions, SqliteRow};
use sqlx::{query::Query, Decode, Row, Sqlite, SqliteConnection, SqlitePool, TypeInfo, ValueRef};
use tokio::sync::OnceCell;

/// How long main holds a request it has no news for.
pub const HOLD: Duration = Duration::from_secs(10);
/// A copy not heard from for this long is away.
const AWAY_AFTER: Duration = Duration::from_secs(15);
/// How large an answer gets, about. A row is never split.
const ANSWER_BYTES: usize = 4 * 1024 * 1024;

/// Tables that stay each server's own: loudness is measured by whoever plays the track, by the ids
/// of its own library, and the rest is the copying itself. (The search index is made anew from the
/// messages, and SQLite's own tables are left alone.)
const NOT_COPIED: &[&str] = &["music_loudness", "copy_log", "copy_position"];

/// A table that is copied. Columns are in the order of their names, whatever the order they were
/// added in.
pub struct Table {
    pub name: String,
    pub columns: Vec<String>,
    /// The primary key's columns.
    pub key: Vec<String>,
}

impl Table {
    fn columns_sql(&self) -> String {
        self.columns.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ")
    }

    /// `"a" = ? AND "b" = ?`
    fn by_key(&self) -> String {
        self.key.iter().map(|c| format!("\"{c}\" = ?")).collect::<Vec<_>>().join(" AND ")
    }

    fn column(&self, name: &str) -> Option<usize> {
        self.columns.iter().position(|c| c == name)
    }
}

/// What a database holds: each table's columns with their place in its key, and the unique indexes
/// made after their tables.
struct Layout {
    columns: Vec<(String, String, i64)>,
    unique: Vec<String>,
}

async fn layout(db: &mut SqliteConnection) -> sqlx::Result<Layout> {
    let columns = sqlx::query_as(
        "SELECT m.name, c.name, c.pk FROM sqlite_master m JOIN pragma_table_info(m.name) c
         WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*' AND m.name NOT GLOB 'messages_fts*'
         ORDER BY m.name, c.name",
    )
    .fetch_all(&mut *db)
    .await?;
    let unique = sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE %' ORDER BY name")
        .fetch_all(db)
        .await?;
    Ok(Layout { columns, unique })
}

/// The layout this version of Flux gives a new database. An older one may hold more (tables and
/// columns long unused), which isn't copied.
async fn known() -> sqlx::Result<Layout> {
    let new = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await?;
    crate::db::migrate(&new).await?;
    let known = layout(&mut *new.acquire().await?).await;
    known
}

/// What is copied, and what the other server must have the same of.
pub struct Copied {
    /// By name.
    pub tables: Vec<Table>,
    /// The tables and their columns, the unique indexes (a pair of rows that main allows and the copy
    /// doesn't would lose one of them there), and how many data repairs this version knows.
    shape: String,
}

pub async fn copied(db: &mut SqliteConnection) -> sqlx::Result<Copied> {
    let (known, here) = (known().await?, layout(db).await?);
    let columns = here.columns.into_iter().filter(|column| known.columns.contains(column));
    let tables = group(columns);
    let mut all: Vec<String> = tables.iter().map(|t| format!("{}({})", t.name, t.columns.join(","))).collect();
    all.extend(here.unique.into_iter().filter(|index| known.unique.contains(index)));
    all.push(crate::db::REPAIRS.len().to_string());
    Ok(Copied { tables, shape: format!("{:x}", Sha256::digest(all.join(";"))) })
}

fn group(columns: impl Iterator<Item = (String, String, i64)>) -> Vec<Table> {
    let mut tables: Vec<(Table, Vec<(i64, String)>)> = Vec::new();
    for (table, column, key) in columns {
        if NOT_COPIED.contains(&table.as_str()) {
            continue;
        }
        if tables.last().is_none_or(|(last, _)| last.name != table) {
            tables.push((Table { name: table, columns: Vec::new(), key: Vec::new() }, Vec::new()));
        }
        let (last, keys) = tables.last_mut().expect("just added");
        if key > 0 {
            keys.push((key, column.clone()));
        }
        last.columns.push(column);
    }
    tables
        .into_iter()
        .map(|(table, mut keys)| {
            keys.sort();
            Table { key: keys.into_iter().map(|(_, column)| column).collect(), ..table }
        })
        .filter(|table| !table.key.is_empty())
        .collect()
}

/// A value of the database on its way, exactly as SQLite holds it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Cell {
    Null,
    Int(i64),
    Text(String),
    /// Its bits in hex: a decimal might not come back the same.
    Real { real: String },
    /// Base64.
    Blob { blob: String },
}

impl Cell {
    fn read(row: &SqliteRow, column: usize) -> sqlx::Result<Self> {
        let value = row.try_get_raw(column)?;
        if value.is_null() {
            return Ok(Self::Null);
        }
        let kind = value.type_info().name().to_string();
        match kind.as_str() {
            "INTEGER" => <i64 as Decode<Sqlite>>::decode(value).map(Self::Int),
            "REAL" => <f64 as Decode<Sqlite>>::decode(value).map(|n| Self::Real { real: format!("{:016x}", n.to_bits()) }),
            "BLOB" => <Vec<u8> as Decode<Sqlite>>::decode(value).map(|b| Self::Blob { blob: BASE64.encode(b) }),
            _ => <String as Decode<Sqlite>>::decode(value).map(Self::Text),
        }
        .map_err(sqlx::Error::Decode)
    }

    fn size(&self) -> usize {
        match self {
            Self::Text(s) | Self::Blob { blob: s } => s.len() + 3,
            _ => 24,
        }
    }

    fn bind<'q>(&'q self, query: Query<'q, Sqlite, SqliteArguments<'q>>) -> sqlx::Result<Query<'q, Sqlite, SqliteArguments<'q>>> {
        Ok(match self {
            Self::Null => query.bind(None::<i64>),
            Self::Int(n) => query.bind(*n),
            Self::Text(s) => query.bind(s.as_str()),
            Self::Real { real } => {
                let bits = u64::from_str_radix(real, 16).map_err(|e| sqlx::Error::Decode(Box::new(e)))?;
                query.bind(f64::from_bits(bits))
            }
            Self::Blob { blob } => query.bind(BASE64.decode(blob).map_err(|e| sqlx::Error::Decode(Box::new(e)))?),
        })
    }
}

fn read_row(row: &SqliteRow, from: usize, table: &Table) -> sqlx::Result<Vec<Cell>> {
    (from..from + table.columns.len()).map(|column| Cell::read(row, column)).collect()
}

fn bind_all<'q>(mut query: Query<'q, Sqlite, SqliteArguments<'q>>, cells: &'q [Cell]) -> sqlx::Result<Query<'q, Sqlite, SqliteArguments<'q>>> {
    for cell in cells {
        query = cell.bind(query)?;
    }
    Ok(query)
}

/// How far a copy has come: the last note of main's log it has. The mark is random, so a log that
/// started over, or a database put back from a backup, is noticed though its numbers go on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, sqlx::FromRow)]
pub struct Position {
    pub seq: i64,
    pub mark: String,
}

/// POST /api/peer/copy/changes: what a copy asks of main, over and over.
#[derive(Debug, Serialize, Deserialize)]
pub struct Ask {
    /// None: it has nothing yet.
    pub from: Option<Position>,
    pub shape: String,
    pub files: FilesTold,
}

/// The uploads a copy says it holds.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct FilesTold {
    /// Forget what it said before.
    pub anew: bool,
    /// Attachment ids it hadn't told of.
    pub held: Vec<String>,
    /// How many it lacks, those main itself doesn't have included.
    pub missing: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "what", rename_all = "camelCase")]
pub enum Answer {
    /// The copy's position isn't in the log (any more): take every table, then the changes from here.
    StartOver { at: Position },
    #[serde(rename_all = "camelCase")]
    Changes {
        changed: Vec<Change>,
        at: Position,
        /// Main doesn't know (any more) which uploads the copy holds.
        tell_files: bool,
    },
}

/// A row as it is now, by its key; None when it is gone.
#[derive(Debug, Serialize, Deserialize)]
pub struct Change {
    pub table: String,
    pub key: Vec<Cell>,
    pub row: Option<Vec<Cell>>,
}

/// POST /api/peer/copy/page: a stretch of a table.
#[derive(Debug, Serialize, Deserialize)]
pub struct PageAsk {
    pub shape: String,
    pub table: String,
    pub after: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Page {
    pub rows: Vec<Vec<Cell>>,
    /// Where the next one starts; None after the last.
    pub next: Option<i64>,
}

/// How a copy stands, for the admins.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Standing {
    /// It has everything but, perhaps, some uploads.
    Current,
    CatchingUp,
    /// It runs another version of Flux, so its tables differ.
    OtherVersion,
    Away,
}

#[derive(Default)]
struct Heard {
    at: Option<Instant>,
    current: Option<Instant>,
    other_version: bool,
    /// The attachments it holds; None until it told all of them.
    held: Option<HashSet<String>>,
    missing: usize,
}

fn lately(at: Option<Instant>) -> bool {
    at.is_some_and(|at| at.elapsed() < AWAY_AFTER)
}

/// What main knows of the copies, by server id.
#[derive(Default)]
pub struct Copies {
    copied: OnceCell<Copied>,
    heard: Mutex<HashMap<String, Heard>>,
}

impl Copies {
    /// They don't change while the server runs.
    async fn copied(&self, db: &SqlitePool) -> sqlx::Result<&Copied> {
        self.copied.get_or_try_init(|| async { copied(&mut *db.acquire().await?).await }).await
    }

    fn note<T>(&self, id: &str, note: impl FnOnce(&mut Heard) -> T) -> T {
        let mut heard = self.heard.lock().unwrap();
        let heard = heard.entry(id.to_string()).or_default();
        heard.at = Some(Instant::now());
        note(heard)
    }

    /// Takes in what a copy says of its uploads. True when main must be told of all of them.
    fn told_of_files(&self, id: &str, files: &FilesTold) -> bool {
        self.note(id, |heard| {
            heard.missing = files.missing;
            if files.anew {
                heard.held = Some(HashSet::new());
            }
            match &mut heard.held {
                Some(held) => {
                    held.extend(files.held.iter().cloned());
                    false
                }
                None => true,
            }
        })
    }

    pub fn standing(&self, id: &str) -> (Standing, usize) {
        let heard = self.heard.lock().unwrap();
        let Some(heard) = heard.get(id).filter(|heard| lately(heard.at)) else {
            return (Standing::Away, 0);
        };
        let standing = if heard.other_version {
            Standing::OtherVersion
        } else if lately(heard.current) {
            Standing::Current
        } else {
            Standing::CatchingUp
        };
        (standing, heard.missing)
    }

    pub fn is_there(&self, id: &str) -> bool {
        self.heard.lock().unwrap().get(id).is_some_and(|heard| lately(heard.at))
    }

    /// Whether that server, there right now, holds this attachment.
    pub fn holds(&self, id: &str, attachment: &str) -> bool {
        let heard = self.heard.lock().unwrap();
        heard.get(id).is_some_and(|heard| lately(heard.at) && heard.held.as_ref().is_some_and(|held| held.contains(attachment)))
    }
}
