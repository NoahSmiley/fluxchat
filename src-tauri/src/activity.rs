//! Detects a running game or music player so it can be shown as the user's activity.

use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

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

struct KnownApp {
    /// Lowercase process name without the `.exe` suffix.
    executable: &'static str,
    name: &'static str,
    kind: ActivityKind,
}

const fn playing(executable: &'static str, name: &'static str) -> KnownApp {
    KnownApp {
        executable,
        name,
        kind: ActivityKind::Playing,
    }
}

const fn listening(executable: &'static str, name: &'static str) -> KnownApp {
    KnownApp {
        executable,
        name,
        kind: ActivityKind::Listening,
    }
}

const KNOWN_APPS: &[KnownApp] = &[
    playing("valorant", "Valorant"),
    playing("valorant-win64-shipping", "Valorant"),
    playing("cs2", "Counter-Strike 2"),
    playing("overwatch", "Overwatch 2"),
    playing("r5apex", "Apex Legends"),
    playing("destiny2", "Destiny 2"),
    playing("escapefromtarkov", "Escape From Tarkov"),
    playing("helldivers2", "Helldivers 2"),
    playing("pubg-win64-shipping", "PUBG"),
    playing("cod", "Call of Duty"),
    playing("fortniteclient-win64-shipping", "Fortnite"),
    playing("rustclient", "Rust"),
    playing("leagueoflegends", "League of Legends"),
    playing("dota2", "Dota 2"),
    playing("minecraft", "Minecraft"),
    playing("terraria", "Terraria"),
    playing("starfield", "Starfield"),
    playing("eldenring", "Elden Ring"),
    playing("cyberpunk2077", "Cyberpunk 2077"),
    playing("baldur", "Baldur's Gate 3"),
    playing("bg3", "Baldur's Gate 3"),
    playing("bg3_dx11", "Baldur's Gate 3"),
    playing("palworld-win64-shipping", "Palworld"),
    playing("rocketleague", "Rocket League"),
    playing("forzahorizon5", "Forza Horizon 5"),
    playing("gta5", "Grand Theft Auto V"),
    playing("gta6", "Grand Theft Auto VI"),
    playing("robloxplayerbeta", "Roblox"),
    playing("tekken 8", "Tekken 8"),
    playing("startupsimulator", "Startup Simulator"),
    listening("spotify", "Spotify"),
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
        .find(|app| app.executable == executable)
        .map(|app| DetectedActivity {
            name: app.name,
            activity_type: app.kind,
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
