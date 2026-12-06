//! Detects a running game or music player so it can be shown as the user's activity.

use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use ActivityKind::{Listening, Playing};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Playing,
    Listening,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedActivity {
    name: &'static str,
    activity_type: ActivityKind,
}

/// Lowercase process names without the `.exe` suffix, the name shown and what the user is doing.
const KNOWN_APPS: &[(&str, &str, ActivityKind)] = &[
    ("valorant", "Valorant", Playing),
    ("valorant-win64-shipping", "Valorant", Playing),
    ("cs2", "Counter-Strike 2", Playing),
    ("overwatch", "Overwatch 2", Playing),
    ("r5apex", "Apex Legends", Playing),
    ("destiny2", "Destiny 2", Playing),
    ("escapefromtarkov", "Escape From Tarkov", Playing),
    ("helldivers2", "Helldivers 2", Playing),
    ("pubg-win64-shipping", "PUBG", Playing),
    ("cod", "Call of Duty", Playing),
    ("fortniteclient-win64-shipping", "Fortnite", Playing),
    ("rustclient", "Rust", Playing),
    ("leagueoflegends", "League of Legends", Playing),
    ("dota2", "Dota 2", Playing),
    ("minecraft", "Minecraft", Playing),
    ("terraria", "Terraria", Playing),
    ("starfield", "Starfield", Playing),
    ("eldenring", "Elden Ring", Playing),
    ("cyberpunk2077", "Cyberpunk 2077", Playing),
    ("baldur", "Baldur's Gate 3", Playing),
    ("bg3", "Baldur's Gate 3", Playing),
    ("bg3_dx11", "Baldur's Gate 3", Playing),
    ("palworld-win64-shipping", "Palworld", Playing),
    ("rocketleague", "Rocket League", Playing),
    ("forzahorizon5", "Forza Horizon 5", Playing),
    ("gta5", "Grand Theft Auto V", Playing),
    ("gta6", "Grand Theft Auto VI", Playing),
    ("robloxplayerbeta", "Roblox", Playing),
    ("tekken 8", "Tekken 8", Playing),
    ("startupsimulator", "Startup Simulator", Playing),
    ("spotify", "Spotify", Listening),
];

/// The first known app found among the running processes. The scan runs on the blocking pool:
/// synchronous commands run on the UI thread, which it held for about 4 ms (770 processes on a
/// Mac) every 15 s in voice.
#[tauri::command]
pub async fn detect_activity() -> Result<Option<DetectedActivity>, String> {
    tauri::async_runtime::spawn_blocking(scan)
        .await
        .map_err(|e| e.to_string())
}

fn scan() -> Option<DetectedActivity> {
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    system
        .processes()
        .values()
        .find_map(|process| identify(&process.name().to_string_lossy()))
}

fn identify(process_name: &str) -> Option<DetectedActivity> {
    let process_name = process_name.to_ascii_lowercase();
    let executable = process_name.strip_suffix(".exe").unwrap_or(&process_name);
    KNOWN_APPS
        .iter()
        .find(|app| app.0 == executable)
        .map(|&(_, name, activity_type)| DetectedActivity {
            name,
            activity_type,
        })
}

#[cfg(test)]
mod tests {
    use super::identify;

    #[test]
    fn matches_process_names_with_or_without_exe_suffix() {
        assert_eq!(
            identify("VALORANT-Win64-Shipping.exe").map(|a| a.name),
            Some("Valorant")
        );
        assert_eq!(
            identify("FortniteClient-Win64-Shipping.exe").map(|a| a.name),
            Some("Fortnite")
        );
        assert_eq!(
            identify("cs2.EXE").map(|a| a.name),
            Some("Counter-Strike 2")
        );
        assert_eq!(identify("Spotify").map(|a| a.name), Some("Spotify"));
        assert!(identify("explorer.exe").is_none());
    }
}
