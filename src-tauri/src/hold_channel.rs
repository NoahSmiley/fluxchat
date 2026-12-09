//! Where the global push-to-talk hook reports presses (global_keys.rs on Windows,
//! global_keys_mac.rs on macOS): only over the channel the main window's own page handed
//! `start_global_key_listen`, never as an app event.
//! Any page or frame allowed to emit events (`core:event:allow-emit`: the main window's pages, the
//! pop-outs, and on Windows any frame Tauri counts as the app's own) could emit one that looks like
//! a press and open the microphone in a call. A channel's messages
//! go to the one page that made it, and only the shell sends on it (docs/ARCHITECTURE.md,
//! "Commands and permissions").

use std::sync::{Mutex, PoisonError};

use serde::Serialize;
use tauri::ipc::Channel;

/// One press or release of the bound key or button.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct HoldKey {
    pub down: bool,
}

/// The channel presses go to: the one the latest `start_global_key_listen` handed over.
static LISTENER: Mutex<Option<Channel<HoldKey>>> = Mutex::new(None);

/// Presses go to `channel` from now on, and to no other.
pub fn listen(channel: Channel<HoldKey>) {
    *LISTENER.lock().unwrap_or_else(PoisonError::into_inner) = Some(channel);
}

/// Presses go nowhere.
pub fn stop() {
    LISTENER.lock().unwrap_or_else(PoisonError::into_inner).take();
}

/// Reports a press (`down`) or release to the listening page, if one is.
pub fn report(down: bool) {
    if let Some(channel) = LISTENER.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
        let _ = channel.send(HoldKey { down });
    }
}

/// What the global hook did since its binding was last set: `global_key_status`, which Settings,
/// Debug, "Copy logs" puts at the top of what it copies, so a key that does nothing on someone's
/// computer shows where it stopped.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    /// A binding is watched (in a call with a hold key bound).
    pub listening: bool,
    /// The `KeyboardEvent.code` watched, and what it drives ("talk", "mute", or none).
    pub key_code: Option<String>,
    pub action: Option<String>,
    pub hook_installed: bool,
    /// The input is held now.
    pub held: bool,
    /// Presses and releases the hook reported.
    pub hook_presses: u32,
    pub hook_releases: u32,
    /// Presses and releases only the input's state showed (Windows): the hook missed them.
    pub polled_presses: u32,
    pub polled_releases: u32,
    /// Times the hook was installed again after missing presses (Windows).
    pub reinstalls: u32,
    /// The last event the hook matched, as the system described it.
    pub last_event: Option<String>,
    /// The longest the hook's callback took, microseconds (Windows).
    pub hook_max_us: u32,
    /// Why the hook couldn't start, if it couldn't.
    pub error: Option<String>,
}

static STATUS: Mutex<Option<KeyStatus>> = Mutex::new(None);

pub fn status() -> KeyStatus {
    STATUS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .unwrap_or_default()
}

pub fn set_status(status: KeyStatus) {
    *STATUS.lock().unwrap_or_else(PoisonError::into_inner) = Some(status);
}

pub fn update_status(change: impl FnOnce(&mut KeyStatus)) {
    change(
        STATUS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert_with(KeyStatus::default),
    );
}
