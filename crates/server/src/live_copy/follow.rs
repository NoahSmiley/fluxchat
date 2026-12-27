//! The copy's side: this server, while another is main, keeps that one's database in its own.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use sqlx::{ConnectOptions, Connection, SqliteConnection};

use super::files::{self, Files};
use super::{bind_all, copied, Answer, Ask, Cell, Change, Copied, Page, PageAsk, Position, Table, HOLD};
use crate::peers::{Peer, PeerError};
use crate::AppState;

/// After a question that went wrong.
const RETRY: Duration = Duration::from_secs(3);
/// After a full copy that failed: twice as long each time, up to this.
const RETRY_FULL: Duration = Duration::from_secs(600);
/// How often a page of a full copy is asked for before giving up on all of it.
const PAGE_TRIES: u32 = 10;
/// For the answer to arrive, over what main may hold it: megabytes over somebody's home upload.
const ANSWER_WITHIN: Duration = Duration::from_secs(60);

type Failure = Box<dyn std::error::Error + Send + Sync>;

/// Copies main for as long as the server runs. Nothing to do on main itself.
pub async fn follow(app: Arc<AppState>) {
    let Some(main) = app.peers.main().cloned() else {
        return;
    };
    let files = Arc::new(Files::default());
    tokio::spawn(files::fetch(app.clone(), main.clone(), files.clone()));
    let mut said: Option<String> = None;
    let mut wait = RETRY;
    loop {
        let mut in_full = false;
        let failed = match Follower::open(&app, &main, &files).await {
            Ok(mut follower) => loop {
                match follower.step(&mut in_full).await {
                    Ok(()) => {
                        wait = RETRY;
                        if said.take().is_some() {
                            tracing::info!("Copying {} again", main.id);
                        }
                    }
                    Err(e) => break e,
                }
            },
            Err(e) => e,
        };
        let failed = failed.to_string();
        if said.as_ref() != Some(&failed) {
            tracing::warn!("Copying {}: {failed}", main.id);
        }
        said = Some(failed);
        tokio::time::sleep(wait).await;
        // Main's upload is somebody's home line: it isn't kept busy with copies that come to nothing.
        wait = if in_full { (wait * 2).min(RETRY_FULL) } else { RETRY };
    }
}

struct Follower<'a> {
    app: &'a AppState,
    main: &'a Peer,
    files: &'a Files,
    /// Its own connection, which leaves foreign keys alone: main's rows arrive in the order they
    /// changed, and what main's cascades removed comes as removals of its own.
    db: SqliteConnection,
    tables: Vec<Table>,
    shape: String,
}

impl<'a> Follower<'a> {
    async fn open(app: &'a AppState, main: &'a Peer, files: &'a Files) -> Result<Self, Failure> {
        let mut db = app.db.connect_options().as_ref().clone().foreign_keys(false).connect().await?;
        let Copied { tables, shape } = copied(&mut db).await?;
        Ok(Self { app, main, files, db, shape, tables })
    }

    /// One question to main, and what its answer asks for. `in_full` is true while that is everything.
    async fn step(&mut self, in_full: &mut bool) -> Result<(), Failure> {
        let from: Option<Position> = sqlx::query_as("SELECT seq, mark FROM copy_position").fetch_optional(&mut self.db).await?;
        let told = self.files.to_tell();
        let sent = told.held.len();
        let ask = Ask { from: from.clone(), shape: self.shape.clone(), files: told };
        let answer: Answer = self.main.call(&self.app.http, "copy/changes", &ask, HOLD + ANSWER_WITHIN).await?;
        self.files.told(sent);
        match answer {
            Answer::StartOver { at } => {
                *in_full = true;
                self.take_everything(&at).await?;
                *in_full = false;
                self.files.look();
            }
            Answer::Changes { changed, at, tell_files } => {
                if tell_files {
                    self.files.tell_anew();
                }
                if from.as_ref() != Some(&at) {
                    self.take(&changed, &at).await?;
                    if changed.iter().any(|c| c.row.is_some() && matches!(c.table.as_str(), "attachments" | "user")) {
                        self.files.look();
                    }
                }
            }
        }
        Ok(())
    }

    /// Writes changed rows, all or none.
    async fn take(&mut self, changed: &[Change], at: &Position) -> Result<(), Failure> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        // Every one of them goes before any comes: a name one row gave up may be another's now.
        let mut rows = Vec::new();
        for change in changed {
            let table = self.tables.iter().find(|t| t.name == change.table).ok_or("a table this server lacks")?;
            if table.name == "messages" {
                reindex(&mut tx, table, change).await?;
            }
            let sql = format!("DELETE FROM \"{}\" WHERE {}", table.name, table.by_key());
            bind_all(sqlx::query(&sql), &change.key)?.execute(&mut *tx).await?;
            rows.extend(change.row.as_ref().map(|row| (table, row)));
        }
        for (table, row) in rows {
            insert(&mut tx, &table.name, table, row).await?;
        }
        stand_at(&mut tx, at).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Takes every table anew. They gather in temporary tables first, so what this server has stays
    /// whole, and free to read, until all of them are here.
    async fn take_everything(&mut self, at: &Position) -> Result<(), Failure> {
        tracing::info!("Taking a full copy of {}", self.main.id);
        let mut count = 0;
        for table in &self.tables {
            let gathering = format!("copying_{}", table.name);
            sqlx::query(&format!("DROP TABLE IF EXISTS temp.\"{gathering}\"")).execute(&mut self.db).await?;
            // No types: values stay as they come.
            sqlx::query(&format!("CREATE TEMP TABLE \"{gathering}\" ({})", table.columns_sql())).execute(&mut self.db).await?;
            let mut after = None;
            loop {
                let ask = PageAsk { shape: self.shape.clone(), table: table.name.clone(), after };
                let page = self.page(&ask).await?;
                let mut tx = self.db.begin().await?;
                for row in &page.rows {
                    insert(&mut tx, &gathering, table, row).await?;
                }
                tx.commit().await?;
                count += page.rows.len();
                after = page.next;
                if after.is_none() {
                    break;
                }
            }
        }
        let aside = self.keep_what_was_here().await?;
        let taken = self.put_in_place(at).await;
        if let (Err(_), Some(aside)) = (&taken, aside) {
            // Nothing was replaced, so it is only a second copy of what is still here.
            let _ = tokio::fs::remove_file(aside).await;
        }
        taken?;
        for table in &self.tables {
            sqlx::query(&format!("DROP TABLE temp.\"copying_{}\"", table.name)).execute(&mut self.db).await?;
        }
        tracing::info!("Copied {count} rows of {}", self.main.id);
        Ok(())
    }

    /// A line that drops for a moment doesn't cost what came before.
    async fn page(&self, ask: &PageAsk) -> Result<Page, PeerError> {
        let mut tries = 1;
        loop {
            match self.main.call(&self.app.http, "copy/page", ask, ANSWER_WITHIN).await {
                Err(PeerError::Unreachable(_)) if tries < PAGE_TRIES => tries += 1,
                answer => return answer,
            }
            tokio::time::sleep(RETRY).await;
        }
    }

    /// What was gathered takes the place of what was here, at once.
    async fn put_in_place(&mut self, at: &Position) -> Result<(), Failure> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        for table in &self.tables {
            let (name, columns) = (&table.name, table.columns_sql());
            sqlx::query(&format!("DELETE FROM main.\"{name}\"")).execute(&mut *tx).await?;
            // Two rows can hold the same unique value here, one read before it gave it up and one
            // after. The later stays, and the other comes back with the changes since.
            sqlx::query(&format!(
                "INSERT OR REPLACE INTO main.\"{name}\" ({columns}) SELECT {columns} FROM temp.\"copying_{name}\" ORDER BY rowid"
            ))
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("DELETE FROM messages_fts").execute(&mut *tx).await?;
        sqlx::query("INSERT INTO messages_fts (message_id, plaintext) SELECT id, content FROM messages ORDER BY created_at, rowid")
            .execute(&mut *tx)
            .await?;
        stand_at(&mut tx, at).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Before main's data takes the place of what this server has: that is put aside in a file of
    /// its own. And it stays where it is when main has no accounts at all, as after losing its disk:
    /// then this is the copy that matters.
    async fn keep_what_was_here(&mut self) -> Result<Option<PathBuf>, Failure> {
        let ours: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM main."user""#).fetch_one(&mut self.db).await?;
        if ours == 0 {
            return Ok(None);
        }
        let theirs: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM temp."copying_user""#).fetch_one(&mut self.db).await?;
        if theirs == 0 {
            return Err(format!(
                "it has no accounts, and this copy has {ours}: keeping them. If main lost its data, make this server main. If the empty one is right, move this server's database file away"
            )
            .into());
        }
        let now = chrono::Utc::now().format("%Y%m%d-%H%M%S");
        let aside = PathBuf::from(format!("{}.before-copy-{now}", self.app.config.database_path));
        sqlx::query("VACUUM INTO ?").bind(aside.to_string_lossy()).execute(&mut self.db).await?;
        tracing::warn!("What this server had is kept in {}", aside.display());
        Ok(Some(aside))
    }
}

async fn insert(db: &mut SqliteConnection, into: &str, table: &Table, row: &[Cell]) -> Result<(), Failure> {
    if row.len() != table.columns.len() {
        return Err("a row of another shape".into());
    }
    let places = vec!["?"; row.len()].join(", ");
    let sql = format!("INSERT OR REPLACE INTO \"{into}\" ({}) VALUES ({places})", table.columns_sql());
    bind_all(sqlx::query(&sql), row)?.execute(db).await?;
    Ok(())
}

async fn stand_at(db: &mut SqliteConnection, at: &Position) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM copy_position").execute(&mut *db).await?;
    sqlx::query("INSERT INTO copy_position (seq, mark) VALUES (?, ?)").bind(at.seq).bind(&at.mark).execute(db).await?;
    Ok(())
}

/// Keeps the search index with the messages. One whose text stays (a pin, its embeds) keeps its
/// place there, as search lists by it.
async fn reindex(db: &mut SqliteConnection, table: &Table, change: &Change) -> Result<(), Failure> {
    let Some(Cell::Text(id)) = change.key.first() else {
        return Ok(());
    };
    let before: Option<String> = sqlx::query_scalar("SELECT content FROM messages WHERE id = ?").bind(id).fetch_optional(&mut *db).await?;
    let now = match (&change.row, table.column("content")) {
        (Some(row), Some(content)) => match row.get(content) {
            Some(Cell::Text(text)) => Some(text),
            _ => None,
        },
        _ => None,
    };
    if before.as_ref() == now {
        return Ok(());
    }
    if before.is_some() {
        crate::db::unindex_message(&mut *db, id).await?;
    }
    if let Some(text) = now {
        sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)").bind(id).bind(text).execute(db).await?;
    }
    Ok(())
}
