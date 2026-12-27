//! The uploads a copy keeps: attachments (emoji, stickers and sounds are attachments too), avatars
//! and profile headers. The copied database says which there are; those missing are fetched from
//! main one at a time, newest first, at `COPY_FILES_KBPS` so calls from the same house don't suffer.
//!
//! Main does the same the other way round ([`fetch_back`]): one that was a copy until its main went
//! away may lack uploads which that server still has.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::{header, StatusCode};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

use super::FilesTold;
use crate::peers::Peer;
use crate::routes::files::stored_path;
use crate::{profile_images, AppState};

/// Ids told to main in one question.
const TELL_AT_ONCE: usize = 10_000;
/// How often it looks without being told to, and how soon after main didn't answer.
const LOOK_EVERY: Duration = Duration::from_secs(600);
const RETRY: Duration = Duration::from_secs(30);
/// How often main looks for uploads it lacks.
const BACK_EVERY: Duration = if cfg!(debug_assertions) { Duration::from_secs(5) } else { Duration::from_secs(300) };
/// A file main doesn't have is asked for again after this long.
const ASK_AGAIN: Duration = Duration::from_secs(6 * 3600);
/// A download that stands still this long is over, and goes on from there later.
const STALLED: Duration = Duration::from_secs(30);

pub struct Files {
    known: Mutex<Known>,
    wake: Notify,
    news: AtomicBool,
}

struct Known {
    /// Attachments here, whole.
    held: HashSet<String>,
    /// Of those, the ones main wasn't told of yet; `anew`: main is to forget the others.
    untold: Vec<String>,
    anew: bool,
    missing: usize,
}

impl Default for Files {
    fn default() -> Self {
        let known = Known { held: HashSet::new(), untold: Vec::new(), anew: true, missing: 0 };
        Self { known: Mutex::new(known), wake: Notify::new(), news: AtomicBool::new(false) }
    }
}

impl Files {
    pub fn to_tell(&self) -> FilesTold {
        let known = self.known.lock().unwrap();
        let held = known.untold.iter().take(TELL_AT_ONCE).cloned().collect();
        FilesTold { anew: known.anew, held, missing: known.missing }
    }

    /// Main took in the first `sent` of them.
    pub fn told(&self, sent: usize) {
        let mut known = self.known.lock().unwrap();
        known.anew = false;
        known.untold.drain(..sent);
    }

    /// Main started again and knows of none.
    pub fn tell_anew(&self) {
        let mut known = self.known.lock().unwrap();
        known.anew = true;
        known.untold = known.held.iter().cloned().collect();
    }

    /// There may be new ones to fetch.
    pub fn look(&self) {
        self.news.store(true, Ordering::Relaxed);
        self.wake.notify_one();
    }

    fn hold(&self, id: &str) {
        let mut known = self.known.lock().unwrap();
        if known.held.insert(id.to_string()) {
            known.untold.push(id.to_string());
        }
    }
}

/// A file main has: what it is called there and here.
struct Wanted {
    /// The attachment's id, or the profile image's name.
    id: String,
    path: PathBuf,
    /// An attachment's length. A profile image's name is its hash instead.
    size: Option<u64>,
}

impl Wanted {
    fn url(&self, main: &Peer) -> String {
        match self.size {
            Some(_) => format!("{}/api/files/{}/file", main.url, self.id),
            None => format!("{}{}{}", main.url, profile_images::URL_PATH, self.id),
        }
    }

    fn is_here(&self) -> bool {
        std::fs::metadata(&self.path).is_ok_and(|file| self.size.map_or(file.len() > 0, |size| file.len() == size))
    }
}

enum Trouble {
    /// That server doesn't have it, or not as the database says.
    NotThere(String),
    /// That server or this one's disk: nothing else would work either.
    Stop(String),
}

/// Fetches what is missing, for as long as the server runs.
pub async fn fetch(app: Arc<AppState>, main: Peer, files: Arc<Files>) {
    let mut not_there: HashMap<String, Instant> = HashMap::new();
    let mut said = false;
    loop {
        files.news.store(false, Ordering::Relaxed);
        let wait = match round(&app, &main, &files, &mut not_there).await {
            Ok(()) => {
                said = false;
                LOOK_EVERY
            }
            Err(e) => {
                if !said {
                    tracing::warn!("Copying files of {}: {e}", main.id);
                }
                said = true;
                RETRY
            }
        };
        tokio::select! {
            () = tokio::time::sleep(wait) => {}
            () = files.wake.notified() => {}
        }
    }
}

async fn round(app: &AppState, main: &Peer, files: &Files, not_there: &mut HashMap<String, Instant>) -> Result<(), String> {
    let wanted = missing(app, files).await.map_err(|e| e.to_string())?;
    let mut lacking = wanted.len();
    not_there.retain(|_, asked| asked.elapsed() < ASK_AGAIN);
    let mut wanted: Vec<Wanted> = wanted.into_iter().filter(|file| !not_there.contains_key(&file.id)).collect();
    wanted.reverse();
    if wanted.len() > 10 {
        tracing::info!("{} files of {} to copy", wanted.len(), main.id);
    }
    loop {
        files.known.lock().unwrap().missing = lacking;
        // Newer ones came meanwhile: they go first.
        if files.news.load(Ordering::Relaxed) {
            files.wake.notify_one();
            return Ok(());
        }
        let Some(file) = wanted.pop() else {
            return Ok(());
        };
        match download(app, main, &file).await {
            Ok(()) => {
                lacking -= 1;
                if file.size.is_some() {
                    files.hold(&file.id);
                }
            }
            Err(Trouble::NotThere(why)) => {
                tracing::warn!("The file {} of {}: {why}", file.id, main.id);
                not_there.insert(file.id, Instant::now());
            }
            Err(Trouble::Stop(why)) => return Err(why),
        }
    }
}

/// On main: gets back from the copies what it lacks and they have, for as long as the server runs.
pub async fn fetch_back(app: Arc<AppState>) {
    let files = Files::default();
    let mut not_there: HashMap<(String, String), Instant> = HashMap::new();
    loop {
        // Often enough for a copy that comes back, seldom enough for a disk with many files.
        tokio::time::sleep(BACK_EVERY).await;
        let wanted = match missing(&app, &files).await {
            Ok(wanted) => wanted,
            Err(e) => {
                tracing::warn!("Looking for uploads this server lacks: {e}");
                continue;
            }
        };
        not_there.retain(|_, asked| asked.elapsed() < ASK_AGAIN);
        for peer in app.peers.all() {
            for file in wanted.iter().filter(|file| !file.is_here()) {
                let asked = (peer.id.clone(), file.id.clone());
                let has = if file.size.is_some() { app.copies.holds(&peer.id, &file.id) } else { app.copies.is_there(&peer.id) };
                if !has || not_there.contains_key(&asked) {
                    continue;
                }
                match download(&app, peer, file).await {
                    Ok(()) => tracing::info!("Got the file {} back from {}", file.id, peer.id),
                    Err(Trouble::NotThere(_)) => {
                        not_there.insert(asked, Instant::now());
                    }
                    Err(Trouble::Stop(why)) => {
                        tracing::warn!("Getting files back from {}: {why}", peer.id);
                        break;
                    }
                }
            }
        }
    }
}

/// What the database names and the disk lacks, the newest first. Notes the rest as held.
async fn missing(app: &AppState, files: &Files) -> sqlx::Result<Vec<Wanted>> {
    let dir = app.config.upload_dir.clone();
    let attachments: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT id, filename, size FROM attachments ORDER BY created_at DESC").fetch_all(&app.db).await?;
    let pictures: Vec<String> = sqlx::query_scalar(
        r#"SELECT image FROM "user" WHERE image LIKE '/api/profile-images/%'
           UNION SELECT banner_css FROM "user" WHERE banner_css LIKE '/api/profile-images/%'"#,
    )
    .fetch_all(&app.db)
    .await?;
    let known = files.known.lock().unwrap().held.clone();
    let pictures = pictures.iter().filter_map(|path| {
        let name = path.strip_prefix(profile_images::URL_PATH)?;
        profile_images::content_type(name)?;
        Some(Wanted { id: name.to_string(), path: profile_images::dir(&dir).join(name), size: None })
    });
    let attachments = attachments.into_iter().filter(|(id, _, _)| !known.contains(id) && is_file_name(id)).map(|(id, name, size)| {
        Wanted { path: stored_path(&dir, &id, &name), id, size: Some(u64::try_from(size).unwrap_or(0)) }
    });
    let all: Vec<Wanted> = pictures.chain(attachments).collect();
    let (here, missing): (Vec<Wanted>, Vec<Wanted>) =
        tokio::task::spawn_blocking(move || all.into_iter().partition(Wanted::is_here)).await.map_err(|_| sqlx::Error::WorkerCrashed)?;
    for file in here.iter().filter(|file| file.size.is_some()) {
        files.hold(&file.id);
    }
    Ok(missing)
}

/// Ids are UUIDs. One that isn't could name a path of its own.
fn is_file_name(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Fetches one file, on from where an earlier try stopped, and puts it in its place once it is whole.
async fn download(app: &AppState, main: &Peer, file: &Wanted) -> Result<(), Trouble> {
    let disk = |e: std::io::Error| Trouble::Stop(format!("writing {}: {e}", file.path.display()));
    let network = |e: reqwest::Error| Trouble::Stop(e.without_url().to_string());
    let partial = Path::new(&app.config.upload_dir).join("copying").join(&file.id);
    for dir in [partial.parent(), file.path.parent()].into_iter().flatten() {
        tokio::fs::create_dir_all(dir).await.map_err(disk)?;
    }
    let mut have = tokio::fs::metadata(&partial).await.map_or(0, |m| m.len());
    if file.size.is_none_or(|size| have >= size) {
        have = 0;
    }
    let mut request = app.http.get(file.url(main));
    if have > 0 {
        request = request.header(header::RANGE, format!("bytes={have}-"));
    }
    let answer = tokio::time::timeout(STALLED, request.send()).await;
    let mut answer = answer.map_err(|_| Trouble::Stop("no answer".into()))?.map_err(network)?;
    let mut out = match answer.status() {
        StatusCode::PARTIAL_CONTENT if have > 0 => tokio::fs::OpenOptions::new().append(true).open(&partial).await.map_err(disk)?,
        StatusCode::OK => tokio::fs::File::create(&partial).await.map_err(disk)?,
        StatusCode::NOT_FOUND => return Err(Trouble::NotThere("not there".into())),
        status => return Err(Trouble::Stop(format!("the answer was {status}"))),
    };
    let (begun, mut bytes) = (Instant::now(), 0u64);
    while let Some(chunk) = tokio::time::timeout(STALLED, answer.chunk()).await.map_err(|_| Trouble::Stop("it stands still".into()))?.map_err(network)? {
        out.write_all(&chunk).await.map_err(disk)?;
        bytes += chunk.len() as u64;
        // At most this fast: 1 kbps is a bit per millisecond.
        if let Some(due) = (bytes * 8).checked_div(u64::from(app.config.copy_files_kbps)) {
            tokio::time::sleep(Duration::from_millis(due).saturating_sub(begun.elapsed())).await;
        }
    }
    // On the disk for certain before it counts as here.
    out.flush().await.map_err(disk)?;
    out.sync_all().await.map_err(disk)?;
    drop(out);
    if !is_whole(&partial, file).await.map_err(disk)? {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(Trouble::NotThere("it isn't what the database says".into()));
    }
    tokio::fs::rename(&partial, &file.path).await.map_err(disk)
}

async fn is_whole(path: &Path, file: &Wanted) -> std::io::Result<bool> {
    if let Some(size) = file.size {
        return Ok(tokio::fs::metadata(path).await?.len() == size);
    }
    let mut bytes = Vec::new();
    tokio::fs::File::open(path).await?.read_to_end(&mut bytes).await?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    Ok(file.id.split('.').next() == Some(hash.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_hears_of_each_file_once_and_of_all_when_it_asks() {
        let files = Files::default();
        files.hold("a");
        files.hold("a");
        let told = files.to_tell();
        assert!(told.anew);
        assert_eq!(told.held, ["a"]);
        // One that comes while the question is on its way waits for the next.
        files.hold("b");
        files.told(1);
        let told = files.to_tell();
        assert!(!told.anew);
        assert_eq!(told.held, ["b"]);
        files.told(1);
        assert!(files.to_tell().held.is_empty());
        files.tell_anew();
        let mut told = files.to_tell();
        told.held.sort();
        assert!(told.anew);
        assert_eq!(told.held, ["a", "b"]);
    }

    #[test]
    fn only_ids_name_files() {
        assert!(is_file_name("6f1c2a3b-4e5d"));
        for id in ["", "..", "a/b", "a\\b", "c:x"] {
            assert!(!is_file_name(id), "{id}");
        }
    }
}
