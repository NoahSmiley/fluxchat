//! The DM keys' two needs from the shell (docs/E2EE.md, "Direct messages"): this computer's name,
//! for the account's list of computers, and saving the recovery key as a file.

use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use tauri::Manager;

/// The computer's network name ("Noahs-MacBook-Pro", "DESKTOP-1A2B3C"), without ".local".
#[tauri::command]
pub fn device_name() -> Option<String> {
    let name = sysinfo::System::host_name()?;
    let name = name.strip_suffix(".local").unwrap_or(&name).trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Writes the recovery key's text to the Downloads folder as "Flux recovery key.txt", or with a
/// number when that name is taken (never over another file), readable by this user only.
/// Returns where it went.
#[tauri::command]
pub fn save_recovery_key(app: tauri::AppHandle, contents: String) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    for n in 1..100 {
        let name = match n {
            1 => "Flux recovery key.txt".to_string(),
            n => format!("Flux recovery key ({n}).txt"),
        };
        let path = dir.join(name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&path) {
            Ok(mut file) => {
                file.write_all(contents.as_bytes())
                    .map_err(|e| e.to_string())?;
                return Ok(path.display().to_string());
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("Downloads already has 99 recovery key files".into())
}
