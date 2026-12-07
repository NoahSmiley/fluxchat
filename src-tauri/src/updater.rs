//! Update checks on the channel the client picks: stable or beta.
//!
//! The stable channel is the endpoint in `tauri.conf.json`; the beta channel is the rolling
//! `latest-beta` release's `latest.json`, so the beta toggle needs no config change. The client
//! passes one of the two (`STABLE_ENDPOINT`, `BETA_ENDPOINT` in src/hooks/useUpdater.ts), and any
//! other endpoint is refused: whatever reached the IPC could otherwise have the app fetch from a
//! server of its choosing, and pick which signed build it installs.

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Updater, UpdaterExt};
use url::Url;

/// The stable channel: the latest release's `latest.json`, as tauri.conf.json names it.
const STABLE_ENDPOINT: &str =
    "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json";
/// The beta channel: the rolling `latest-beta` release's `latest.json`.
const BETA_ENDPOINT: &str =
    "https://github.com/NoahSmiley/fluxchat/releases/download/latest-beta/latest.json";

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

/// `endpoint`, if it is one of the two channels'.
fn channel(endpoint: &str) -> Result<Url, String> {
    if endpoint != STABLE_ENDPOINT && endpoint != BETA_ENDPOINT {
        return Err(format!("{endpoint} isn't one of Flux's update channels"));
    }
    endpoint
        .parse()
        .map_err(|e| format!("invalid update endpoint {endpoint}: {e}"))
}

fn updater(app: &AppHandle, endpoint: &str) -> Result<Updater, String> {
    app.updater_builder()
        .endpoints(vec![channel(endpoint)?])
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_stable_and_beta_channels_are_taken() {
        assert!(channel(STABLE_ENDPOINT).is_ok());
        assert!(channel(BETA_ENDPOINT).is_ok());
        for endpoint in [
            "http://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json",
            "https://github.com/someone/fluxchat/releases/latest/download/latest.json",
            "https://github.com/NoahSmiley/fluxchat/releases/download/v0.5.0/latest.json",
            "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json?x=1",
            "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json#x",
            "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json/",
            "https://evil.example/latest.json",
            "file:///tmp/latest.json",
            "",
        ] {
            assert!(channel(endpoint).is_err(), "{endpoint}");
        }
    }

    #[test]
    fn the_channels_are_the_config_and_the_clients() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            config["plugins"]["updater"]["endpoints"],
            serde_json::json!([STABLE_ENDPOINT])
        );
        let client = include_str!("../../src/hooks/useUpdater.ts");
        assert!(client.contains(&format!("STABLE_ENDPOINT = \"{STABLE_ENDPOINT}\"")));
        assert!(client.contains(&format!("BETA_ENDPOINT = \"{BETA_ENDPOINT}\"")));
    }
}
