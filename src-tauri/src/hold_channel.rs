//! Where the global push-to-talk hook reports presses (global_keys.rs on Windows,
//! global_keys_mac.rs on macOS): only over the channel the main window's own page handed
//! `start_global_key_listen`, never as an app event.
//! Any page or frame allowed to emit events (`core:event:allow-emit`: the main window's pages, the
//! pop-outs, and on Windows a frame Tauri counts as the app's own, such as the Spotify player's)
//! could emit one that looks like a press and open the microphone in a call. A channel's messages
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
