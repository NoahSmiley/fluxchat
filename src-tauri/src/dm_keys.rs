//! The DM keys' two needs from the shell (docs/E2EE.md, "Direct messages"): this computer's name,
//! for the account's list of computers, and saving the recovery key as a file.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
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

/// Where the person chose to save a recovery key, by a one-use token, until the key change is done.
#[derive(Default)]
pub struct KeyFiles(Mutex<HashMap<String, PathBuf>>);

/// A place chosen for the key file: the token to write it with later, and the path to show.
#[derive(serde::Serialize)]
pub struct ChosenFile {
    token: String,
    path: String,
}

/// Asks where to save the recovery key, in the system's save dialog (opening in Documents, named
/// "Flux recovery key.txt"). Writes nothing yet: the key isn't valid until its change is done, and
/// the place may hold the old key's file. The dialog is driven from here, so the webview needs no
/// dialog or file permission, and it never names a path: it gets a token for the one chosen.
/// Nothing when the person cancelled.
#[tauri::command]
pub async fn choose_recovery_key_file(
    app: tauri::AppHandle,
    files: tauri::State<'_, KeyFiles>,
) -> Result<Option<ChosenFile>, String> {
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
    let token = uuid::Uuid::new_v4().simple().to_string();
    let shown = path.display().to_string();
    files.0.lock().unwrap_or_else(|p| p.into_inner()).insert(token.clone(), path);
    Ok(Some(ChosenFile { token, path: shown }))
}

/// Writes the recovery key's text to the place chosen for `token` (once the key change is done),
/// readable by this user only, and forgets the token. Only text that is a recovery key file.
#[tauri::command]
pub fn write_recovery_key_file(
    files: tauri::State<'_, KeyFiles>,
    token: String,
    contents: String,
) -> Result<String, String> {
    write_chosen(&files, &token, &contents)
}

fn write_chosen(files: &KeyFiles, token: &str, contents: &str) -> Result<String, String> {
    if !is_key_file(contents) {
        return Err("That isn't a recovery key file".into());
    }
    let path = files
        .0
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(token)
        .ok_or("No place was chosen for that file")?;
    write_key_file(&path, contents).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// Whether `contents` is what the app writes: short text holding a recovery key (eight groups of
/// five digits).
fn is_key_file(contents: &str) -> bool {
    contents.len() <= 2048
        && contents.lines().any(|line| {
            let groups: Vec<&str> = line.split(' ').collect();
            groups.len() == 8 && groups.iter().all(|g| g.len() == 5 && g.bytes().all(|b| b.is_ascii_digit()))
        })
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
    fn writes_only_to_a_chosen_place_once_and_only_a_key_file() {
        let dir = std::env::temp_dir().join(format!("flux-key-chosen-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        std::fs::write(&path, "the old key's file").unwrap();
        let files = KeyFiles::default();
        files.0.lock().unwrap().insert("t1".into(), path.clone());
        let key = "Flux recovery key\n\n12345 67890 12345 67890 12345 67890 12345 67890\n";
        // Not a key file, or a token nobody was given: nothing is written.
        assert!(write_chosen(&files, "t1", "#!/bin/sh\nanything").is_err());
        assert!(write_chosen(&files, "other", key).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "the old key's file");
        assert_eq!(write_chosen(&files, "t1", key).unwrap(), path.display().to_string());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), key);
        // Once.
        assert!(write_chosen(&files, "t1", key).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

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
