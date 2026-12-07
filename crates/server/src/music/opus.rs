//! Opus copies of library tracks, for listeners whose connection can't carry the original (or past
//! the room's upload budget). Jellyfin transcodes a track once, whole, to Ogg Opus; the server keeps
//! the file in `UPLOAD_DIR/music-cache/opus` beside the YouTube cache (swept the same way), and every
//! such listener streams it by range, like any file. A progressive transcode streamed straight
//! through has no length and no ranges, which WebKit (the macOS app's webview) refuses.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

use super::library::Library;
use super::stream::OPUS_BITRATE;
use super::youtube::{on_disk, still_good, FetchState};

/// A transcode that takes longer than this has failed (a 10-minute track takes seconds).
const TRANSCODE_TIMEOUT: Duration = Duration::from_secs(120);

pub struct OpusCache {
    pub dir: PathBuf,
    jobs: Mutex<HashMap<String, watch::Receiver<FetchState>>>,
}

impl OpusCache {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            jobs: Mutex::default(),
        }
    }

    /// Where the Opus copy of `item_id` stands, starting its transcode unless it is on disk or under
    /// way.
    pub fn get(self: &Arc<Self>, library: &Arc<Library>, item_id: &str) -> watch::Receiver<FetchState> {
        self.get_with(library, item_id, false)
    }

    /// The same, trying a failed transcode again: a listener is asking for it.
    pub fn get_again(self: &Arc<Self>, library: &Arc<Library>, item_id: &str) -> watch::Receiver<FetchState> {
        self.get_with(library, item_id, true)
    }

    fn get_with(self: &Arc<Self>, library: &Arc<Library>, item_id: &str, retry_failed: bool) -> watch::Receiver<FetchState> {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(rx) = jobs.get(item_id).filter(|rx| still_good(&rx.borrow(), retry_failed)) {
            return rx.clone();
        }
        let initial = on_disk(&self.dir, item_id).unwrap_or(FetchState::Fetching);
        let (tx, rx) = watch::channel(initial.clone());
        jobs.insert(item_id.to_string(), rx.clone());
        if initial == FetchState::Fetching {
            let (this, library, item_id) = (Arc::clone(self), Arc::clone(library), item_id.to_string());
            tokio::spawn(async move {
                let state = match tokio::time::timeout(TRANSCODE_TIMEOUT, this.transcode(&library, &item_id)).await {
                    Ok(Ok(state)) => state,
                    Ok(Err(why)) => FetchState::Failed(why),
                    Err(_) => FetchState::Failed("the transcode timed out".into()),
                };
                if let FetchState::Failed(why) = &state {
                    tracing::warn!("Opus copy of library track {item_id}: {why}");
                }
                let _ = tx.send(state);
            });
        }
        rx
    }

    async fn transcode(&self, library: &Library, item_id: &str) -> Result<FetchState, String> {
        tokio::fs::create_dir_all(&self.dir).await.map_err(|e| e.to_string())?;
        let path = self.dir.join(format!("{item_id}.ogg"));
        let part = self.dir.join(format!("{item_id}.ogg.part"));
        let response = library.opus(item_id, OPUS_BITRATE).await.map_err(|e| e.to_string())?;
        let mut file = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            file.write_all(&chunk.map_err(|e| e.to_string())?).await.map_err(|e| e.to_string())?;
        }
        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);
        let size = tokio::fs::metadata(&part).await.map_err(|e| e.to_string())?.len();
        if size == 0 {
            return Err("Jellyfin sent nothing".into());
        }
        tokio::fs::rename(&part, &path).await.map_err(|e| e.to_string())?;
        let done = serde_json::json!({ "ext": "ogg", "size": size });
        tokio::fs::write(self.dir.join(format!("{item_id}.done")), done.to_string())
            .await
            .map_err(|e| e.to_string())?;
        Ok(FetchState::Ready { path, size, mime: "audio/ogg" })
    }

    /// Item ids being transcoded now, which the sweep leaves alone.
    pub fn in_flight(&self) -> Vec<String> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, rx)| *rx.borrow() == FetchState::Fetching)
            .map(|(id, _)| id.clone())
            .collect()
    }
}
