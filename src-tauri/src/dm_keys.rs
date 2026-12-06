//! The DM keys' two needs from the shell (docs/E2EE.md, "Direct messages"): this computer's name,
//! for the account's list of computers, and saving the recovery key as a file.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

/// The name the save dialog suggests.
const FILE_NAME: &str = "Flux recovery key.txt";

/// The computer's network name ("Noahs-MacBook-Pro", "DESKTOP-1A2B3C"), without ".local".
#[tauri::command]
pub fn device_name() -> Option<String> {
    let name = sysinfo::System::host_name()?;
    let name = name.strip_suffix(".local").unwrap_or(&name).trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Asks where to save the recovery key, in the system's save dialog (opening in Documents, named
/// "Flux recovery key.txt"), then writes its text there, readable by this user only. The dialog
/// is driven from here, so the webview needs no dialog or file permission. Returns where it went,
/// or nothing when the person cancelled.
#[tauri::command]
pub async fn save_recovery_key(
    app: tauri::AppHandle,
    contents: String,
) -> Result<Option<String>, String> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Save your recovery key")
        .set_file_name(FILE_NAME)
        .add_filter("Text", &["txt"]);
    if let Ok(documents) = app.path().document_dir() {
        dialog = dialog.set_directory(documents);
    }
    // The dialog runs on the main thread; wait for it off the async runtime.
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| e.to_string())?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path: PathBuf = picked.into_path().map_err(|e| e.to_string())?;
    write_key_file(&path, &contents).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

/// Writes the key's text to `path`, replacing a file there (the dialog already asked), and
/// leaves it readable by its owner only on macOS and Linux, a replaced file included.
fn write_key_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(contents.as_bytes())?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_the_key_owner_only_over_a_file_the_person_chose() {
        let dir = std::env::temp_dir().join(format!("flux-key-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        std::fs::write(&path, "an older, longer file that was there before").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }

        write_key_file(&path, "12345 67890").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "12345 67890");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
