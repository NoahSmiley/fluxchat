//! The calls' MLS messages (docs/E2EE.md), handed to the relay
//! (`crate::e2ee`), which ignores anything not sent from the sender's voice
//! connection in that channel.

use super::Connection;
use crate::AppState;

/// The longest MLS message relayed. Far above a real one (a welcome into a
/// call of a hundred is tens of KB); it stops a participant from parking
/// megabytes in the server's memory or everyone else's.
const MAX_MESSAGE_LEN: usize = 1 << 20;

fn relayable(message: &str) -> bool {
    !message.is_empty() && message.len() <= MAX_MESSAGE_LEN
}

/// `e2ee_key_package` and `e2ee_reset`, which the relay treats alike: a
/// KeyPackage from someone already in the group takes them out and back in.
pub(super) fn key_package(
    state: &AppState,
    conn: &Connection,
    channel_id: &str,
    key_package: String,
) {
    if relayable(&key_package) {
        state
            .gateway
            .e2ee()
            .key_package(channel_id, &conn.user.id, conn.id, key_package);
    }
}

pub(super) fn commit(
    state: &AppState,
    conn: &Connection,
    channel_id: &str,
    epoch: u64,
    commit: String,
    welcome: Option<String>,
) {
    if relayable(&commit) && welcome.as_deref().is_none_or(relayable) {
        state
            .gateway
            .e2ee()
            .commit(channel_id, &conn.user.id, conn.id, epoch, commit, welcome);
    }
}

pub(super) fn ready(state: &AppState, conn: &Connection, channel_id: &str, epoch: u64) {
    state
        .gateway
        .e2ee()
        .ready(channel_id, &conn.user.id, conn.id, epoch);
}
