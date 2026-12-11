//! What the updater keeps on disk, in one folder (`updates` in the app's local data): the
//! package a check downloaded, until it is installed; the mark an install leaves for the launch
//! after it; the channel and the last check's result; and the lock (gate.rs).
//!
//! A package is kept as the plugin downloaded it, after the plugin checked its signature, and is
//! checked again against the release's signature before it is installed (`verify`): the folder
//! is the person's to write to.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};

/// The mark an install leaves before it hands over to the installer (Windows) or swaps the app
/// (macOS): the launch after it reads whether Flux came back on `version`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mark {
    /// The version being installed.
    pub version: String,
    /// The version it replaces.
    pub from: String,
    /// When the install started, in milliseconds since the Unix epoch.
    pub at: u64,
}

/// The updater's settings and its last result, kept across launches.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
    /// The beta channel instead of the stable one.
    pub beta: bool,
    /// When a check last got an answer, in milliseconds since the Unix epoch.
    pub last_check: Option<u64>,
    /// What went wrong the last time, until a check gets an answer.
    pub error: Option<String>,
}

pub struct Disk {
    dir: PathBuf,
}

/// A version as part of a file name: what semver allows, nothing that could leave the folder.
fn file_safe(version: &str) -> String {
    version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
        .collect()
}

impl Disk {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn package_path(&self, version: &str) -> PathBuf {
        self.dir.join(format!("Flux-{}.update", file_safe(version)))
    }

    /// The package kept for `version`, if there is one.
    pub fn package(&self, version: &str) -> Option<Vec<u8>> {
        fs::read(self.package_path(version)).ok()
    }

    /// Keeps `package` as `version`'s (written whole, then put in place), and drops any other.
    pub fn keep_package(&self, version: &str, package: &[u8]) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        self.drop_packages();
        let path = self.package_path(version);
        let part = path.with_extension("part");
        fs::write(&part, package)?;
        fs::rename(&part, &path)
    }

    /// Removes every kept package (and any half-written one).
    pub fn drop_packages(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("Flux-") && (name.ends_with(".update") || name.ends_with(".part")) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    fn mark_path(&self) -> PathBuf {
        self.dir.join("installing.json")
    }

    pub fn mark(&self) -> Option<Mark> {
        serde_json::from_slice(&fs::read(self.mark_path()).ok()?).ok()
    }

    pub fn set_mark(&self, mark: &Mark) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        fs::write(self.mark_path(), serde_json::to_vec(mark)?)
    }

    pub fn clear_mark(&self) {
        let _ = fs::remove_file(self.mark_path());
    }

    fn saved_path(&self) -> PathBuf {
        self.dir.join("state.json")
    }

    pub fn saved(&self) -> Saved {
        fs::read(self.saved_path())
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, saved: &Saved) {
        let write = fs::create_dir_all(&self.dir)
            .and_then(|()| fs::write(self.saved_path(), serde_json::to_vec(saved)?));
        if let Err(e) = write {
            log::warn!("updates: couldn't save the updater's state: {e}");
        }
    }
}

fn base64_text(value: &str) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value.trim())
        .map_err(|e| format!("not base64: {e}"))?;
    String::from_utf8(bytes).map_err(|_| "not text".to_string())
}

/// Whether `package` is what `signature` (a release's, base64 as latest.json gives it) signs,
/// under `pubkey` (base64, as tauri.conf.json gives it): the plugin's own check, for a package
/// kept on disk since it was downloaded.
pub fn verify(package: &[u8], signature: &str, pubkey: &str) -> Result<(), String> {
    let key =
        PublicKey::decode(&base64_text(pubkey).map_err(|e| format!("the public key is {e}"))?)
            .map_err(|e| format!("the public key doesn't read: {e}"))?;
    let signature =
        Signature::decode(&base64_text(signature).map_err(|e| format!("the signature is {e}"))?)
            .map_err(|e| format!("the signature doesn't read: {e}"))?;
    key.verify(package, &signature, true)
        .map_err(|e| format!("the package isn't the signed one: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway key made for these tests (`tauri signer generate`), and its signature of
    /// `PACKAGE` (`tauri signer sign`). Nothing else uses it.
    const TEST_PUBKEY: &str = include_str!("test-key.pub");
    const TEST_SIGNATURE: &str = include_str!("test-package.sig");
    const PACKAGE: &[u8] = b"Flux test package\n";

    fn disk() -> (tempfile::TempDir, Disk) {
        let dir = tempfile::tempdir().unwrap();
        let disk = Disk::new(dir.path().join("updates"));
        (dir, disk)
    }

    #[test]
    fn a_package_is_kept_whole_and_alone_until_dropped() {
        let (_dir, disk) = disk();
        assert_eq!(disk.package("0.9.0"), None);
        disk.keep_package("0.9.0", b"old").unwrap();
        disk.keep_package("0.9.1", b"new").unwrap();
        assert_eq!(disk.package("0.9.0"), None, "keeping one drops the others");
        assert_eq!(disk.package("0.9.1").as_deref(), Some(&b"new"[..]));
        disk.drop_packages();
        assert_eq!(disk.package("0.9.1"), None);
    }

    #[test]
    fn a_version_never_names_a_file_outside_the_folder() {
        let (_dir, disk) = disk();
        let path = disk.package_path("../../evil/1.0.0");
        assert_eq!(path.parent(), Some(disk.dir()));
        assert_eq!(path.file_name().unwrap(), "Flux-....evil1.0.0.update");
    }

    #[test]
    fn the_mark_and_the_saved_state_come_back_as_written() {
        let (_dir, disk) = disk();
        assert_eq!(disk.mark(), None);
        assert_eq!(disk.saved(), Saved::default());
        let mark = Mark {
            version: "0.9.0".into(),
            from: "0.8.4".into(),
            at: 42,
        };
        disk.set_mark(&mark).unwrap();
        assert_eq!(disk.mark(), Some(mark));
        disk.clear_mark();
        assert_eq!(disk.mark(), None);
        let saved = Saved {
            beta: true,
            last_check: Some(7),
            error: Some("offline".into()),
        };
        disk.save(&saved);
        assert_eq!(disk.saved(), saved);
    }

    #[test]
    fn only_the_signed_package_verifies() {
        assert_eq!(verify(PACKAGE, TEST_SIGNATURE, TEST_PUBKEY), Ok(()));
        let mut tampered = PACKAGE.to_vec();
        tampered[0] ^= 1;
        assert!(verify(&tampered, TEST_SIGNATURE, TEST_PUBKEY).is_err());
        // Flux's real key didn't sign it.
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let flux_key = config["plugins"]["updater"]["pubkey"].as_str().unwrap();
        assert!(verify(PACKAGE, TEST_SIGNATURE, flux_key).is_err());
        assert!(verify(PACKAGE, "not a signature", TEST_PUBKEY).is_err());
    }
}
