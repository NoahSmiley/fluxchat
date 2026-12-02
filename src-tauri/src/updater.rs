//! Update checks against an endpoint chosen by the client.
//!
//! The endpoint in `tauri.conf.json` is the stable channel. The client passes either that URL or
//! the rolling `latest-beta` release's `latest.json`, so the beta toggle needs no config change.

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Updater, UpdaterExt};

#[derive(Serialize)]
pub struct AvailableUpdate {
    version: String,
    body: Option<String>,
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    downloaded: usize,
    total: Option<u64>,
}

fn updater(app: &AppHandle, endpoint: &str) -> Result<Updater, String> {
    let url = endpoint
        .parse()
        .map_err(|e| format!("invalid update endpoint {endpoint}: {e}"))?;
    app.updater_builder()
        .endpoints(vec![url])
        .and_then(|builder| builder.build())
        .map_err(|e| e.to_string())
}

/// Returns the newer version announced by `endpoint`, or `None` when already up to date.
#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    endpoint: String,
) -> Result<Option<AvailableUpdate>, String> {
    let update = updater(&app, &endpoint)?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    Ok(update.map(|update| AvailableUpdate {
        version: update.version,
        body: update.body,
    }))
}

/// Downloads and installs the update announced by `endpoint`, emitting `update-progress`
/// events along the way. The client relaunches the app afterwards.
#[tauri::command]
pub async fn download_and_install_update(app: AppHandle, endpoint: String) -> Result<(), String> {
    let update = updater(&app, &endpoint)?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no update available".to_string())?;

    let mut downloaded = 0;
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk;
                let _ = app.emit("update-progress", DownloadProgress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())
}
