//! Which launch may install: one lock file every running Flux holds, and the mark an install
//! leaves (disk.rs).
//!
//! A Flux that is open holds the lock shared. A launch takes it exclusively while it checks,
//! downloads and installs, and shares it once Flux is open. So a launch that finds it
//!
//! * free is the only Flux: it checks, and may install (which closes any Flux).
//! * shared is a second window beside one that is open, perhaps in a call: it opens without
//!   checking, as installing would close the other.
//! * held exclusively comes while another launch is checking or installing: it quits, and the
//!   other one opens Flux. A second launch never runs a second installer.
//!
//! On Windows the installer runs after Flux has quit (the plugin hands over and exits), so the
//! lock is free while it works; the mark covers that time: a launch that finds an install of a
//! newer version started under a minute ago quits too, as the installer opens Flux when it's done.
//! A mark older than that, of a version Flux isn't, is an install that didn't finish: that launch
//! opens the version that is there, and the next one tries again.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

use semver::Version;

use super::disk::Mark;

/// How long after an install starts its installer may still be at work (Windows).
pub const INSTALLER_WINDOW_MS: u64 = 60_000;

/// What the lock said about other Flux processes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Others {
    /// None is running.
    None,
    /// One is open (it holds the lock shared).
    Open,
    /// One is checking or installing an update (it holds the lock exclusively).
    Updating,
}

/// The lock as this process holds it.
pub struct Lock {
    file: Option<File>,
}

impl Lock {
    /// No lock: a build that doesn't check at launch takes no part.
    pub fn none() -> Self {
        Self { file: None }
    }

    /// Takes the lock in `dir`: exclusively if no other Flux holds it, else shared if every
    /// holder shares it. Without a lock file (a folder that can't be written), it carries on as
    /// though alone.
    pub fn take(dir: &Path) -> (Self, Others) {
        let file = std::fs::create_dir_all(dir).and_then(|()| {
            OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(dir.join("lock"))
        });
        let file = match file {
            Ok(file) => file,
            Err(e) => {
                log::warn!("updates: no lock file ({e}); checking as though alone");
                return (Self { file: None }, Others::None);
            }
        };
        match file.try_lock() {
            Ok(()) => return (Self { file: Some(file) }, Others::None),
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(e)) => {
                log::warn!("updates: the lock failed ({e}); checking as though alone");
                return (Self { file: None }, Others::None);
            }
        }
        match file.try_lock_shared() {
            Ok(()) => (Self { file: Some(file) }, Others::Open),
            Err(_) => (Self { file: None }, Others::Updating),
        }
    }

    /// From exclusive to shared, once Flux is open. Waits while another launch holds it
    /// exclusively (it got it between the two steps); run it off the main thread.
    pub fn share(&self) {
        if let Some(file) = &self.file {
            let _ = file.unlock();
            if let Err(e) = file.lock_shared() {
                log::warn!("updates: couldn't share the lock: {e}");
            }
        }
    }

    /// From shared to exclusive, to install while Flux is running: only when no other Flux is
    /// open, which installing would close. Shared again if it isn't.
    pub fn take_alone(&self) -> bool {
        let Some(file) = &self.file else {
            return true;
        };
        let _ = file.unlock();
        if file.try_lock().is_ok() {
            return true;
        }
        let _ = file.try_lock_shared();
        false
    }

    /// Lets go, just before Flux starts again on the installed version.
    pub fn release(&self) {
        if let Some(file) = &self.file {
            let _ = file.unlock();
        }
    }
}

/// How this launch starts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Start {
    /// The only Flux: check, and install what is found.
    Check,
    /// The launch the last install started, now on `version`: open at once (that install checked).
    JustUpdated { from: String },
    /// The last install, of `version`, didn't bring Flux back on it: open this version, and try
    /// again next launch.
    DidNotFinish { version: String },
    /// Another Flux is open: open without checking.
    OthersOpen,
    /// Another Flux is installing an update (or checking for one), and will open Flux: quit.
    Quit,
}

/// Decides how a launch of `current` starts, from what the lock said, the mark the last install
/// left, the time (milliseconds since the Unix epoch), and whether the installer runs after Flux
/// has quit (Windows).
pub fn decide(
    others: Others,
    mark: Option<&Mark>,
    current: &str,
    now: u64,
    installer_runs_apart: bool,
) -> Start {
    if others == Others::Updating {
        return Start::Quit;
    }
    if let Some(mark) = mark {
        if mark.version == current {
            return Start::JustUpdated {
                from: mark.from.clone(),
            };
        }
        let newer = match (Version::parse(&mark.version), Version::parse(current)) {
            (Ok(marked), Ok(current)) => marked > current,
            _ => false,
        };
        if newer {
            // A clock set back makes the mark look new for as long as it was moved; that one is
            // taken as old.
            let installing =
                installer_runs_apart && now >= mark.at && now - mark.at < INSTALLER_WINDOW_MS;
            if installing {
                return Start::Quit;
            }
            if others == Others::None {
                return Start::DidNotFinish {
                    version: mark.version.clone(),
                };
            }
        }
        // A mark of an older version is left from before this one was installed some other way.
    }
    match others {
        Others::None => Start::Check,
        _ => Start::OthersOpen,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(version: &str, at: u64) -> Mark {
        Mark {
            version: version.into(),
            from: "0.8.4".into(),
            at,
        }
    }

    const NOW: u64 = 1_000_000_000;

    #[test]
    fn alone_checks_beside_an_open_flux_opens_and_beside_an_update_quits() {
        assert_eq!(decide(Others::None, None, "0.8.4", NOW, true), Start::Check);
        assert_eq!(
            decide(Others::Open, None, "0.8.4", NOW, true),
            Start::OthersOpen
        );
        assert_eq!(
            decide(Others::Updating, None, "0.8.4", NOW, true),
            Start::Quit
        );
        assert_eq!(
            decide(
                Others::Updating,
                Some(&mark("0.8.5", NOW)),
                "0.8.5",
                NOW,
                false
            ),
            Start::Quit
        );
    }

    #[test]
    fn the_launch_an_install_started_opens_at_once() {
        for windows in [true, false] {
            assert_eq!(
                decide(
                    Others::None,
                    Some(&mark("0.8.5", NOW - 5_000)),
                    "0.8.5",
                    NOW,
                    windows
                ),
                Start::JustUpdated {
                    from: "0.8.4".into()
                }
            );
        }
    }

    #[test]
    fn while_the_windows_installer_works_another_launch_quits() {
        let fresh = mark("0.8.5", NOW - 10_000);
        assert_eq!(
            decide(Others::None, Some(&fresh), "0.8.4", NOW, true),
            Start::Quit
        );
        // macOS installs inside Flux, which holds the lock while it does: a mark it left with
        // the lock free is an install that stopped.
        assert_eq!(
            decide(Others::None, Some(&fresh), "0.8.4", NOW, false),
            Start::DidNotFinish {
                version: "0.8.5".into()
            }
        );
    }

    #[test]
    fn an_install_that_never_came_back_opens_this_version_and_is_tried_again_next_time() {
        let old = mark("0.8.5", NOW - INSTALLER_WINDOW_MS - 1);
        assert_eq!(
            decide(Others::None, Some(&old), "0.8.4", NOW, true),
            Start::DidNotFinish {
                version: "0.8.5".into()
            }
        );
        // A clock moved back doesn't hold launches off.
        let ahead = mark("0.8.5", NOW + 3_600_000);
        assert_eq!(
            decide(Others::None, Some(&ahead), "0.8.4", NOW, true),
            Start::DidNotFinish {
                version: "0.8.5".into()
            }
        );
        assert_eq!(
            decide(Others::Open, Some(&old), "0.8.4", NOW, true),
            Start::OthersOpen
        );
    }

    #[test]
    fn a_mark_from_before_this_version_is_ignored() {
        assert_eq!(
            decide(Others::None, Some(&mark("0.8.3", NOW)), "0.8.4", NOW, true),
            Start::Check
        );
        assert_eq!(
            decide(
                Others::None,
                Some(&mark("garbage", NOW)),
                "0.8.4",
                NOW,
                true
            ),
            Start::Check
        );
    }

    #[test]
    fn the_lock_tells_a_second_launch_what_the_first_is_doing() {
        let dir = tempfile::tempdir().unwrap();
        let (first, others) = Lock::take(dir.path());
        assert_eq!(others, Others::None);

        // The first is checking or installing: the second must not.
        let (_second, others) = Lock::take(dir.path());
        assert_eq!(others, Others::Updating);

        // The first is open: a second opens beside it, without checking.
        first.share();
        let (second, others) = Lock::take(dir.path());
        assert_eq!(others, Others::Open);

        // Neither may install while the other is open.
        assert!(!first.take_alone());
        assert!(!second.take_alone());
        drop(second);
        assert!(first.take_alone(), "alone once the other has quit");
        let (_third, others) = Lock::take(dir.path());
        assert_eq!(
            others,
            Others::Updating,
            "the first holds it while it installs"
        );
        first.release();
        drop(_third);
        let (_fourth, others) = Lock::take(dir.path());
        assert_eq!(others, Others::None);
    }
}
