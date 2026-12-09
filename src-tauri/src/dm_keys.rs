//! The DM keys' need from the shell (docs/E2EE.md, "Direct messages"): this computer's name, for
//! the account's list of computers.

/// The computer's network name ("Noahs-MacBook-Pro", "DESKTOP-1A2B3C"), without ".local".
#[tauri::command]
pub fn device_name() -> Option<String> {
    let name = sysinfo::System::host_name()?;
    let name = name.strip_suffix(".local").unwrap_or(&name).trim();
    (!name.is_empty()).then(|| name.to_string())
}
