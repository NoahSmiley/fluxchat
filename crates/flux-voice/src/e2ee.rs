//! End-to-end frame encryption for the voice room (docs/E2EE.md, "Frame keys").
//!
//! Every participant has its own key per epoch, handed in by the call's MLS
//! member as 32 raw bytes. LiveKit derives the 128-bit AES-GCM frame key from
//! them with PBKDF2 (SHA-256, 100,000 rounds, salt `LKFrameEncryptionKey`),
//! the same on Rust and JS, and keeps them in a ring of 16 per
//! participant: index `epoch mod 16`.
//! Receivers take the index from each frame's trailer, so old and new keys
//! both decrypt while a change goes round.
//!
//! The sender encrypts with its own index (`FrameCryptorTransformer::key_index_`
//! in libwebrtc), which installing a key never moves: our next key goes in
//! when the epoch changes and is used only once [`FrameKeys::send_index`] is
//! set at `e2ee_execute`. Until an index is chosen the sender's index lies
//! outside the ring, so libwebrtc finds no key and drops every frame: a call
//! fails closed, it never goes out in clear. A reset of the call's group, its
//! failure, or the app rejoining it points the sender back there
//! ([`FrameKeys::clear_send_index`]): nothing goes out under an old key while
//! the group moves on.
//!
//! Only the group's members are played ([`FrameKeys::set_group`]), and LiveKit
//! can't forget a key, so one nobody may use any more is overwritten with
//! random bytes: all 16 slots of someone who left the group, and every slot of
//! a member that isn't one of the group's live epochs (docs/E2EE.md, "The key
//! schedule": the executed epoch and the newest, at most two). Someone who
//! left and comes back into the LiveKit room with an old token is neither
//! played nor decrypted, and can't pass frames off as a member's under a key
//! from before they left.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::{Duration, Instant};

use livekit::e2ee::key_provider::{KeyProvider, KeyProviderOptions};
use livekit::e2ee::{E2eeOptions, EncryptionType};
use livekit::prelude::Room;
use livekit::webrtc::native::frame_cryptor::EncryptionState as LkEncryptionState;
use parking_lot::{Mutex, MutexGuard};
use serde::{Deserialize, Serialize};

use crate::VoiceError;

/// LiveKit's default key ring: index = epoch mod 16.
pub const KEY_RING_SIZE: u32 = 16;
/// Frame secrets are 32 bytes (the MLS exporter's output).
pub const KEY_LEN: usize = 32;
/// The sender's index before the protocol picks one: no key can be there.
const NO_SEND_INDEX: i32 = KEY_RING_SIZE as i32;
/// Frames of a participant that may fail to decrypt (counted since one of
/// their keys was last installed) before libwebrtc reports DecryptionFailed
/// (livekit-client's default). Past it libwebrtc stops trying any of that
/// participant's keys until one is installed again, even for a sender that
/// has moved to a key that matches; the client re-arms them (see
/// [`FrameKeys::rearm`]) so that sender is heard again.
const FAILURE_TOLERANCE: i32 = 10;

/// What LiveKit's frame cryptor last reported for a participant's audio, plus
/// `Unencrypted`: their microphone was published without encryption, so this
/// client does not play it (or, for ourselves, the server would not take an
/// encrypted microphone, so nothing is sent).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EncryptionState {
    New,
    Ok,
    EncryptionFailed,
    DecryptionFailed,
    MissingKey,
    KeyRatcheted,
    InternalError,
    Unencrypted,
}

impl From<LkEncryptionState> for EncryptionState {
    fn from(s: LkEncryptionState) -> Self {
        match s {
            LkEncryptionState::New => Self::New,
            LkEncryptionState::Ok => Self::Ok,
            LkEncryptionState::EncryptionFailed => Self::EncryptionFailed,
            LkEncryptionState::DecryptionFailed => Self::DecryptionFailed,
            LkEncryptionState::MissingKey => Self::MissingKey,
            LkEncryptionState::KeyRatcheted => Self::KeyRatcheted,
            LkEncryptionState::InternalError => Self::InternalError,
        }
    }
}

impl EncryptionState {
    /// The frame cryptor couldn't decrypt (or encrypt) a frame.
    fn is_cryptor_failure(self) -> bool {
        matches!(
            self,
            Self::EncryptionFailed
                | Self::DecryptionFailed
                | Self::MissingKey
                | Self::InternalError
        )
    }
}

/// How long someone's frames must go on failing to decrypt, with their
/// microphone live, before the call says it can't decrypt them.
///
/// When someone mutes (deafens, lets go of push to talk, or a moderator
/// mutes them), LiveKit's SFU stops forwarding their microphone and sends a
/// second of Opus silence of its own on their track, in clear, ending in its
/// "server-injected" trailer. No frame skips decryption ("No frame skips
/// decryption", docs/E2EE.md), so each of those fails here, often before the
/// mute itself arrives, and nothing of theirs comes after it to say otherwise
/// until they speak again. A failure while their microphone is muted (or gone)
/// says nothing about their frames, and one that starts as they go quiet
/// doesn't last; a key that really doesn't decrypt what they send does.
pub(crate) const UNREADABLE_AFTER: Duration = Duration::from_secs(2);

/// One participant's frame encryption: what LiveKit's cryptor last reported,
/// and what the UI is shown of it. The UI is shown our own, and anything but
/// a failure, as reported (`Unencrypted` too: a microphone published in clear
/// is never theirs to mute away). Someone else's failure is shown only once
/// it has lasted [`UNREADABLE_AFTER`] with their microphone live, and only
/// while it stays live: muted, they are shown as `New` (nothing to say).
#[derive(Debug)]
pub(crate) struct FrameState {
    reported: EncryptionState,
    local: bool,
    /// Since when their frames have failed with their microphone live.
    failing_since: Option<Instant>,
    /// What the UI was last told, if anything.
    shown: Option<EncryptionState>,
}

impl FrameState {
    pub fn new(reported: EncryptionState, local: bool) -> Self {
        Self {
            reported,
            local,
            failing_since: None,
            shown: None,
        }
    }

    /// What the cryptor (or the publication) last said.
    pub fn reported(&self) -> EncryptionState {
        self.reported
    }

    pub fn is_local(&self) -> bool {
        self.local
    }

    /// The cryptor said `state`; [`Self::judge`] decides what the UI sees.
    pub fn report(&mut self, state: EncryptionState) {
        self.reported = state;
    }

    /// What the UI should be told now, with their microphone `live`
    /// (published, subscribed and not muted) or not, if that changed.
    pub fn judge(&mut self, live: bool, now: Instant) -> Option<EncryptionState> {
        let show = if self.local || !self.reported.is_cryptor_failure() {
            self.failing_since = None;
            self.reported
        } else if live {
            let since = *self.failing_since.get_or_insert(now);
            if now.duration_since(since) < UNREADABLE_AFTER {
                return None;
            }
            self.reported
        } else {
            // Nothing of theirs comes: nothing is said of it, and a failure
            // said before is taken back until they send again.
            self.failing_since = None;
            self.gone()?
        };
        if self.shown == Some(show) {
            return None;
        }
        self.shown = Some(show);
        Some(show)
    }

    /// A failure not shown yet: to be judged again as time passes, and as
    /// their microphone comes and goes.
    pub fn pending(&self) -> bool {
        !self.local && self.reported.is_cryptor_failure() && self.shown != Some(self.reported)
    }

    /// Their microphone is muted or gone (or they are): what the UI should be
    /// told instead of a problem it was shown, since nothing of theirs comes
    /// to decrypt.
    pub fn gone(&self) -> Option<EncryptionState> {
        self.shown
            .filter(|s| s.is_cryptor_failure() || *s == EncryptionState::Unencrypted)
            .map(|_| EncryptionState::New)
    }
}

/// Checks a key and its index before anything is installed.
pub(crate) fn check_key(index: u32, key: &[u8]) -> Result<(), VoiceError> {
    check_index(index)?;
    if key.len() != KEY_LEN {
        return Err(VoiceError::E2ee(format!(
            "a frame key is {KEY_LEN} bytes, not {}",
            key.len()
        )));
    }
    Ok(())
}

fn check_index(index: u32) -> Result<(), VoiceError> {
    if index >= KEY_RING_SIZE {
        return Err(VoiceError::E2ee(format!(
            "key index {index} is outside the ring of {KEY_RING_SIZE}"
        )));
    }
    Ok(())
}

fn provider_options() -> KeyProviderOptions {
    KeyProviderOptions {
        // Keys come from the group, never from ratcheting: no PBKDF2 rounds
        // spent guessing on a frame that does not decrypt.
        ratchet_window_size: 0,
        failure_tolerance: FAILURE_TOLERANCE,
        key_ring_size: KEY_RING_SIZE as i32,
        ..KeyProviderOptions::default()
    }
}

/// The call's group as of its latest epoch, as the call's MLS member reports it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeGroup {
    pub epoch: u64,
    /// Every member's identity (their user id), ours included.
    pub members: Vec<String>,
    /// The epochs whose keys stay live (docs/E2EE.md, "The key schedule").
    pub live_epochs: Vec<u64>,
}

/// A change to one ring slot, decided under [`FrameKeys`]'s lock and made
/// outside it (a PBKDF2 derivation). It is made only while it is still the
/// slot's latest change, so an overwrite never lands on a key given after it.
pub(crate) struct KeyWrite {
    identity: String,
    index: u32,
    key: Vec<u8>,
    /// A real key (kept for [`FrameKeys::rearm`]), not random bytes.
    real: bool,
    version: u64,
    generation: u64,
}

/// The keys of the next or current call. A fresh set per call: a key
/// provider cannot forget a key, and one call's keys must never encrypt
/// another's audio.
pub(crate) struct FrameKeys {
    /// Counts resets, so a key derived while the call ended is not kept.
    generation: u64,
    provider: KeyProvider,
    /// The latest key given per identity and its index, to re-arm a
    /// participant libwebrtc gave up on.
    latest: HashMap<String, (u32, Vec<u8>)>,
    send_index: Option<u32>,
    /// The group's members as of its latest epoch (ours included): only they
    /// are played. Empty until the first epoch, and while the group is being
    /// joined again.
    group: HashSet<String>,
    /// Ring slots holding a real key, by identity.
    real: HashMap<String, BTreeSet<u32>>,
    /// Each slot's latest change.
    versions: HashMap<(String, u32), u64>,
    next_version: u64,
}

impl Default for FrameKeys {
    fn default() -> Self {
        Self {
            generation: 0,
            provider: KeyProvider::new(provider_options()),
            latest: HashMap::new(),
            send_index: None,
            group: HashSet::new(),
            real: HashMap::new(),
            versions: HashMap::new(),
            next_version: 0,
        }
    }
}

impl FrameKeys {
    /// The room's encryption options: per-participant keys, AES-GCM.
    pub fn options(&self) -> E2eeOptions {
        E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: self.provider.clone(),
        }
    }

    /// Drops every key, the group and the send index: the call is over.
    pub fn reset(&mut self) {
        *self = Self {
            generation: self.generation + 1,
            ..Self::default()
        };
    }

    /// A real key for `identity` at `index`, to make with [`KeyStore::apply_all`].
    fn write(&mut self, identity: &str, index: u32, key: Vec<u8>) -> (KeyProvider, KeyWrite) {
        self.real
            .entry(identity.to_string())
            .or_default()
            .insert(index);
        let write = self.next_write(identity, index, key, true);
        (self.provider.clone(), write)
    }

    fn next_write(&mut self, identity: &str, index: u32, key: Vec<u8>, real: bool) -> KeyWrite {
        self.next_version += 1;
        self.versions
            .insert((identity.to_string(), index), self.next_version);
        KeyWrite {
            identity: identity.to_string(),
            index,
            key,
            real,
            version: self.next_version,
            generation: self.generation,
        }
    }

    /// Random bytes for `identity` at `index`.
    fn overwrite(&mut self, identity: &str, index: u32) -> KeyWrite {
        let mut key = vec![0u8; KEY_LEN];
        if let Err(e) = getrandom::getrandom(&mut key) {
            // Zeros are still no key anyone was given.
            log::error!("no random bytes to overwrite a frame key with: {e}");
        }
        self.next_write(identity, index, key, false)
    }

    /// Whether `write` is still its slot's latest change, in this call.
    fn is_latest(&self, write: &KeyWrite) -> bool {
        write.generation == self.generation
            && self
                .versions
                .get(&(write.identity.clone(), write.index))
                == Some(&write.version)
    }

    /// `write` went in: a real key is the one to re-arm with.
    fn made(&mut self, write: KeyWrite) {
        if write.real && write.generation == self.generation {
            self.latest.insert(write.identity, (write.index, write.key));
        }
    }

    /// The group as of its latest epoch, or `None` while there is none
    /// (joining, resetting, failed: nobody is played). Returns the overwrites
    /// to make: every slot of anyone holding keys who isn't a member, and each
    /// member's slots other than the live epochs' (ours too: the sender is
    /// always on a live one, and if it weren't, random bytes are what it
    /// should send under). A key overwritten is never re-armed. With `None`
    /// nothing is overwritten until the next group.
    pub fn set_group(&mut self, group: Option<&E2eeGroup>) -> (KeyProvider, Vec<KeyWrite>) {
        let Some(group) = group else {
            self.group.clear();
            return (self.provider.clone(), Vec::new());
        };
        let ring = u64::from(KEY_RING_SIZE);
        let keep: HashSet<u32> = group
            .live_epochs
            .iter()
            .map(|epoch| (epoch % ring) as u32)
            .collect();
        let members: HashSet<String> = group.members.iter().cloned().collect();
        let mut holders: Vec<String> = self.real.keys().cloned().collect();
        holders.sort();
        let mut writes = Vec::new();
        for identity in holders {
            let slots: Vec<u32> = if members.contains(&identity) {
                let Some(real) = self.real.get_mut(&identity) else {
                    continue;
                };
                let stale: Vec<u32> = real
                    .iter()
                    .copied()
                    .filter(|i| !keep.contains(i))
                    .collect();
                for i in &stale {
                    real.remove(i);
                }
                if self
                    .latest
                    .get(&identity)
                    .is_some_and(|(i, _)| stale.contains(i))
                {
                    self.latest.remove(&identity);
                }
                stale
            } else {
                self.real.remove(&identity);
                self.latest.remove(&identity);
                (0..KEY_RING_SIZE).collect()
            };
            for index in slots {
                writes.push(self.overwrite(&identity, index));
            }
        }
        self.group = members;
        (self.provider.clone(), writes)
    }

    /// For a room that only sends (the native stream, whose keys are all its
    /// own): overwrites every slot holding a real key but `keep`, the one
    /// the sender is on (none: every slot). The stream gets each key as it
    /// switches to it, so nothing else is ever needed.
    pub fn retain_send_slot(&mut self, keep: Option<u32>) -> (KeyProvider, Vec<KeyWrite>) {
        let mut holders: Vec<String> = self.real.keys().cloned().collect();
        holders.sort();
        let mut writes = Vec::new();
        for identity in holders {
            let Some(real) = self.real.get_mut(&identity) else {
                continue;
            };
            let stale: Vec<u32> = real.iter().copied().filter(|i| Some(*i) != keep).collect();
            for i in &stale {
                real.remove(i);
            }
            for index in stale {
                writes.push(self.overwrite(&identity, index));
            }
        }
        (self.provider.clone(), writes)
    }

    /// Whether `identity` is in the group, so may be played.
    pub fn plays(&self, identity: &str) -> bool {
        self.group.contains(identity)
    }

    /// Our sender switches to the key at `index`: returns the index to point the room's frame
    /// cryptors at ([`apply_send_index`]).
    pub fn set_send_index(&mut self, index: u32) -> Result<i32, VoiceError> {
        check_index(index)?;
        self.send_index = Some(index);
        Ok(self.send_index())
    }

    /// Our sender goes back to no key: nothing it sends goes out until the
    /// next [`Self::set_send_index`]. Returns the index to apply.
    pub fn clear_send_index(&mut self) -> i32 {
        self.send_index = None;
        self.send_index()
    }

    /// The index our sender uses: the protocol's, or one with no key.
    pub fn send_index(&self) -> i32 {
        self.send_index.map_or(NO_SEND_INDEX, |i| i as i32)
    }

    /// The key to install again for `identity` so libwebrtc tries its keys
    /// once more (installing any key clears its failure count): a member's
    /// latest.
    pub fn rearm(&self, identity: &str) -> Option<(u32, Vec<u8>)> {
        if !self.plays(identity) {
            return None;
        }
        self.latest.get(identity).cloned()
    }
}

/// [`FrameKeys`], and a lock every key change holds while it derives, so the
/// changes to a slot land in the order they were decided.
#[derive(Default)]
pub(crate) struct KeyStore {
    keys: Mutex<FrameKeys>,
    installing: Mutex<()>,
}

impl KeyStore {
    pub fn lock(&self) -> MutexGuard<'_, FrameKeys> {
        self.keys.lock()
    }

    /// Installs a real key for `identity` at `index` (a PBKDF2 derivation:
    /// run it off latency-sensitive threads).
    pub fn install_key(&self, identity: &str, index: u32, key: Vec<u8>) {
        let (provider, write) = self.keys.lock().write(identity, index, key);
        self.apply(&provider, write);
    }

    /// Makes each of `writes` that is still its slot's latest change
    /// (blocking, a PBKDF2 derivation each).
    pub fn apply_all(&self, provider: &KeyProvider, writes: Vec<KeyWrite>) {
        for write in writes {
            self.apply(provider, write);
        }
    }

    fn apply(&self, provider: &KeyProvider, write: KeyWrite) {
        let _installing = self.installing.lock();
        if !self.keys.lock().is_latest(&write) {
            return;
        }
        install(provider, &write.identity, write.index, write.key.clone());
        self.keys.lock().made(write);
    }
}

/// Installs `key` for `identity` at `index` (a PBKDF2 derivation: run it off
/// latency-sensitive threads).
pub(crate) fn install(provider: &KeyProvider, identity: &str, index: u32, key: Vec<u8>) {
    let identity = livekit::prelude::ParticipantIdentity(identity.to_string());
    provider.set_key(&identity, index as i32, key);
}

/// Checks that the room's local identity is the one this client must have: the signed-in user's
/// id in the voice room, `<userId>-stream` for the native stream (docs/E2EE.md, "Whose
/// connection it is"). The server picks a token's identity, and LiveKit can hand a reconnecting
/// participant another one. Our frames under another identity are taken as that person's, and
/// our sender looks its key up by that identity: with a member's, it would send under their key.
pub(crate) fn check_identity(room: &Room, expected: &str) -> Result<(), VoiceError> {
    let actual = room.local_participant().identity().0;
    if actual == expected {
        Ok(())
    } else {
        Err(identity_error(expected, &actual))
    }
}

pub(crate) fn identity_error(expected: &str, actual: &str) -> VoiceError {
    VoiceError::E2ee(format!(
        "the server connected this client as {actual:?}, not {expected:?}"
    ))
}

/// Points every local frame cryptor (the voice room's microphone; the stream's video and audio)
/// at the send index.
pub(crate) fn apply_send_index(room: &Room, index: i32) {
    let local = room.local_participant().identity();
    for ((identity, _), cryptor) in room.e2ee_manager().frame_cryptors() {
        if identity == local {
            cryptor.set_key_index(index);
        }
    }
}

/// Whether every local publication sends through an enabled frame cryptor (pointed at the send
/// index on the way); `None` with nothing published. LiveKit attaches a cryptor only when the
/// server's answer marks the track encrypted, so a server that dropped the mark would otherwise
/// get the track in clear.
pub(crate) fn local_encrypted(room: &Room, send_index: i32) -> Option<bool> {
    let local = room.local_participant();
    let identity = local.identity();
    let cryptors = room.e2ee_manager().frame_cryptors();
    let mut published = false;
    for (sid, publication) in local.track_publications() {
        published = true;
        match cryptors.get(&(identity.clone(), sid)) {
            Some(c) if publication.encryption_type() != EncryptionType::None && c.enabled() => {
                c.set_key_index(send_index);
            }
            _ => return Some(false),
        }
    }
    published.then_some(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(name: &str) -> livekit::prelude::ParticipantIdentity {
        livekit::prelude::ParticipantIdentity(name.into())
    }

    /// The group at rest: only its epoch is live.
    fn group(epoch: u64, members: &[&str]) -> E2eeGroup {
        live(epoch, members, &[epoch])
    }

    fn live(epoch: u64, members: &[&str], live_epochs: &[u64]) -> E2eeGroup {
        E2eeGroup {
            epoch,
            members: members.iter().map(|m| m.to_string()).collect(),
            live_epochs: live_epochs.to_vec(),
        }
    }

    /// Sets the group and makes its overwrites, as the client does.
    fn set_group(store: &KeyStore, g: Option<&E2eeGroup>) -> usize {
        let (provider, writes) = store.lock().set_group(g);
        let n = writes.len();
        store.apply_all(&provider, writes);
        n
    }

    fn provider(store: &KeyStore) -> KeyProvider {
        store.lock().provider.clone()
    }

    #[test]
    fn keys_and_indexes_are_checked() {
        assert!(check_key(0, &[7; KEY_LEN]).is_ok());
        assert!(check_key(15, &[7; KEY_LEN]).is_ok());
        assert!(check_key(16, &[7; KEY_LEN]).is_err());
        assert!(check_key(0, &[7; 16]).is_err());
        assert!(check_key(0, &[]).is_err());
        assert!(check_index(15).is_ok());
        assert!(check_index(16).is_err());
    }

    #[test]
    fn no_send_index_has_no_key() {
        let store = KeyStore::default();
        assert_eq!(store.lock().send_index(), KEY_RING_SIZE as i32);
        // Every slot of the ring filled: the sender's default still has none.
        for i in 0..KEY_RING_SIZE {
            store.install_key("me", i, vec![i as u8; KEY_LEN]);
            assert!(provider(&store).get_key(&id("me"), i as i32).is_some());
        }
        let none = store.lock().send_index();
        assert!(provider(&store).get_key(&id("me"), none).is_none());
    }

    #[test]
    fn installed_keys_are_kept_per_identity_and_index() {
        let store = KeyStore::default();
        store.install_key("a", 3, vec![1; KEY_LEN]);
        store.install_key("a", 4, vec![2; KEY_LEN]);
        let p = provider(&store);
        // The material is what was given; the old index still holds its key.
        assert_eq!(p.get_key(&id("a"), 3), Some(vec![1; KEY_LEN]));
        assert_eq!(p.get_key(&id("a"), 4), Some(vec![2; KEY_LEN]));
        assert_eq!(p.get_key(&id("b"), 3), None);
        set_group(&store, Some(&group(4, &["me", "a"])));
        let mut keys = store.lock();
        assert_eq!(keys.rearm("a"), Some((4, vec![2; KEY_LEN])));
        assert!(keys.rearm("b").is_none());
        assert_eq!(keys.set_send_index(4).unwrap(), 4);
        assert_eq!(keys.send_index(), 4);
        assert!(keys.set_send_index(16).is_err());
        assert_eq!(keys.clear_send_index(), NO_SEND_INDEX);
        assert_eq!(keys.send_index(), NO_SEND_INDEX);
    }

    #[test]
    fn a_reset_forgets_the_call() {
        let store = KeyStore::default();
        store.install_key("a", 0, vec![1; KEY_LEN]);
        set_group(&store, Some(&group(0, &["me", "a"])));
        store.lock().set_send_index(0).unwrap();
        // A key decided for the old call and made after it ended goes nowhere.
        let (old, late) = store.lock().write("a", 1, vec![2; KEY_LEN]);
        store.lock().reset();
        store.apply_all(&old, vec![late]);
        assert_eq!(old.get_key(&id("a"), 1), None);
        let new = provider(&store);
        assert_eq!(new.get_key(&id("a"), 0), None);
        let keys = store.lock();
        assert!(keys.rearm("a").is_none());
        assert!(!keys.plays("a"));
        assert_eq!(keys.send_index(), KEY_RING_SIZE as i32);
    }

    #[test]
    fn only_the_groups_members_are_played() {
        let store = KeyStore::default();
        store.install_key("a", 0, vec![1; KEY_LEN]);
        // Keys alone don't make a member: nothing is played before the first group.
        assert!(!store.lock().plays("a"));
        set_group(&store, Some(&group(0, &["me", "a"])));
        assert!(store.lock().plays("a"));
        assert!(!store.lock().plays("eve"));
        // No group (a reset): nobody, and nothing overwritten until the next one.
        assert_eq!(set_group(&store, None), 0);
        assert!(!store.lock().plays("a"));
        assert_eq!(provider(&store).get_key(&id("a"), 0), Some(vec![1; KEY_LEN]));
    }

    #[test]
    fn someone_who_left_has_every_slot_overwritten() {
        let store = KeyStore::default();
        store.install_key("a", 3, vec![1; KEY_LEN]);
        store.install_key("b", 2, vec![2; KEY_LEN]);
        store.install_key("b", 3, vec![3; KEY_LEN]);
        set_group(&store, Some(&group(3, &["me", "a", "b"])));
        // b leaves at epoch 4 (3 still live: its execute hasn't come).
        assert_eq!(
            set_group(&store, Some(&live(4, &["me", "a"], &[3, 4]))),
            KEY_RING_SIZE as usize
        );
        let p = provider(&store);
        let mut seen = HashSet::new();
        for i in 0..KEY_RING_SIZE as i32 {
            let key = p.get_key(&id("b"), i).expect("every slot holds something");
            assert_eq!(key.len(), KEY_LEN);
            assert!(key != vec![2; KEY_LEN] && key != vec![3; KEY_LEN], "slot {i}");
            seen.insert(key);
        }
        assert_eq!(seen.len(), KEY_RING_SIZE as usize, "random, not one value");
        assert_eq!(p.get_key(&id("a"), 3), Some(vec![1; KEY_LEN]));
        let keys = store.lock();
        assert!(!keys.plays("b"));
        // Never re-armed with the key they had.
        assert!(keys.rearm("b").is_none());
    }

    #[test]
    fn only_the_live_epochs_slots_stay() {
        let store = KeyStore::default();
        for (epoch, byte) in [(1u32, 1u8), (2, 2), (3, 3)] {
            store.install_key("a", epoch, vec![byte; KEY_LEN]);
        }
        // A change going round: the executed epoch 2 and the newest, 3.
        assert_eq!(set_group(&store, Some(&live(3, &["me", "a"], &[2, 3]))), 1);
        let p = provider(&store);
        let one = p.get_key(&id("a"), 1).unwrap();
        assert_ne!(one, vec![1; KEY_LEN]);
        assert_eq!(p.get_key(&id("a"), 2), Some(vec![2; KEY_LEN]));
        assert_eq!(p.get_key(&id("a"), 3), Some(vec![3; KEY_LEN]));
        // At rest, 3 alone: 2 goes too.
        assert_eq!(set_group(&store, Some(&group(3, &["me", "a"]))), 1);
        assert_ne!(provider(&store).get_key(&id("a"), 2), Some(vec![2; KEY_LEN]));
        // The ring wraps: epochs 16 and 17 keep slots 0 and 1, so 3 goes.
        store.install_key("a", 1, vec![17; KEY_LEN]);
        assert_eq!(set_group(&store, Some(&live(17, &["me", "a"], &[16, 17]))), 1);
        let p = provider(&store);
        assert_eq!(p.get_key(&id("a"), 1), Some(vec![17; KEY_LEN]));
        assert_ne!(p.get_key(&id("a"), 3), Some(vec![3; KEY_LEN]));
    }

    #[test]
    fn our_own_key_outside_the_live_epochs_goes_too() {
        let store = KeyStore::default();
        store.install_key("me", 1, vec![1; KEY_LEN]);
        store.install_key("me", 2, vec![2; KEY_LEN]);
        store.lock().set_send_index(1).unwrap();
        // While 1 is the executed epoch, the sender's slot stays.
        assert_eq!(set_group(&store, Some(&live(2, &["me"], &[1, 2]))), 0);
        assert_eq!(provider(&store).get_key(&id("me"), 1), Some(vec![1; KEY_LEN]));
        // Once it isn't live, it is random bytes even if the sender were still on it: a
        // sender left on a retired key sends what nobody can decrypt.
        assert_eq!(set_group(&store, Some(&group(2, &["me"]))), 1);
        assert_ne!(provider(&store).get_key(&id("me"), 1), Some(vec![1; KEY_LEN]));
    }

    #[test]
    fn an_overwrite_never_lands_on_a_newer_key() {
        let store = KeyStore::default();
        store.install_key("b", 5, vec![5; KEY_LEN]);
        set_group(&store, Some(&group(5, &["me", "b"])));
        // b leaves, and is back with a new key at 6 before the overwrites are made.
        let (p, writes) = store.lock().set_group(Some(&group(6, &["me"])));
        assert_eq!(writes.len(), KEY_RING_SIZE as usize);
        store.install_key("b", 6, vec![6; KEY_LEN]);
        store.apply_all(&p, writes);
        assert_eq!(p.get_key(&id("b"), 6), Some(vec![6; KEY_LEN]));
        assert_ne!(p.get_key(&id("b"), 5), Some(vec![5; KEY_LEN]));
        set_group(&store, Some(&live(7, &["me", "b"], &[6, 7])));
        assert_eq!(store.lock().rearm("b"), Some((6, vec![6; KEY_LEN])));
        // Once 6 retires its key is gone, and is never re-armed.
        set_group(&store, Some(&group(7, &["me", "b"])));
        assert!(store.lock().rearm("b").is_none());
    }

    #[test]
    fn a_room_that_only_sends_keeps_only_the_slot_it_sends_with() {
        let store = KeyStore::default();
        store.install_key("me-stream", 4, vec![4; KEY_LEN]);
        store.install_key("me-stream", 5, vec![5; KEY_LEN]);
        let (p, writes) = store.lock().retain_send_slot(Some(5));
        assert_eq!(writes.len(), 1);
        store.apply_all(&p, writes);
        assert_ne!(p.get_key(&id("me-stream"), 4), Some(vec![4; KEY_LEN]));
        assert_eq!(p.get_key(&id("me-stream"), 5), Some(vec![5; KEY_LEN]));
        // Dropped: nothing kept.
        let (p, writes) = store.lock().retain_send_slot(None);
        assert_eq!(writes.len(), 1);
        store.apply_all(&p, writes);
        assert_ne!(p.get_key(&id("me-stream"), 5), Some(vec![5; KEY_LEN]));
    }

    #[test]
    fn the_group_comes_in_camel_case() {
        let g: E2eeGroup =
            serde_json::from_str(r#"{"epoch": 3, "members": ["a", "b"], "liveEpochs": [2, 3]}"#)
                .unwrap();
        assert_eq!(g, live(3, &["a", "b"], &[2, 3]));
        // A group that doesn't say which epochs are live is refused, not taken as all of them.
        assert!(serde_json::from_str::<E2eeGroup>(r#"{"epoch": 3, "members": ["a"]}"#).is_err());
    }

    #[test]
    fn states_serialize_for_the_ui() {
        assert_eq!(
            serde_json::to_string(&EncryptionState::MissingKey).unwrap(),
            "\"missingKey\""
        );
        assert_eq!(
            serde_json::to_string(&EncryptionState::from(LkEncryptionState::DecryptionFailed))
                .unwrap(),
            "\"decryptionFailed\""
        );
    }
}

/// What the UI is shown of someone's frame encryption ([`FrameState`]).
#[cfg(test)]
mod frame_state_tests {
    use super::*;
    use EncryptionState::{DecryptionFailed, MissingKey, New, Ok, Unencrypted};

    /// bob, heard: his frames decrypt with his microphone live.
    fn heard_at(t0: Instant) -> FrameState {
        let mut bob = FrameState::new(Ok, false);
        assert_eq!(bob.judge(true, t0), Some(Ok));
        bob
    }

    fn ms(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    #[test]
    fn going_quiet_is_never_a_failure() {
        let t0 = Instant::now();
        let mut bob = heard_at(t0);
        // He mutes: the server's silence fails to decrypt before his mute arrives, and goes on
        // failing (nothing of his follows) for as long as he is muted.
        bob.report(DecryptionFailed);
        assert_eq!(bob.judge(true, ms(t0, 1000)), None);
        assert_eq!(bob.judge(false, ms(t0, 1010)), None);
        assert!(bob.pending(), "judged again while it lasts");
        for at in [3_000, 10_000, 60_000] {
            assert_eq!(bob.judge(false, ms(t0, at)), None, "still muted at {at} ms");
        }
        // He unmutes: his first frame decrypts.
        assert_eq!(bob.judge(true, ms(t0, 60_000)), None);
        bob.report(Ok);
        assert_eq!(bob.judge(true, ms(t0, 60_015)), None, "Ok all along");
        assert!(!bob.pending());
        // A mute that arrives late, under the limit, all the same.
        bob.report(MissingKey);
        assert_eq!(bob.judge(true, ms(t0, 70_000)), None);
        assert_eq!(bob.judge(true, ms(t0, 71_900)), None);
        assert_eq!(bob.judge(false, ms(t0, 71_950)), None);
        assert_eq!(bob.judge(false, ms(t0, 90_000)), None);
    }

    #[test]
    fn frames_that_go_on_failing_while_sent_are_shown() {
        let t0 = Instant::now();
        let mut bob = heard_at(t0);
        bob.report(DecryptionFailed);
        assert_eq!(bob.judge(true, ms(t0, 1000)), None);
        assert!(bob.pending());
        assert_eq!(bob.judge(true, ms(t0, 2999)), None);
        assert_eq!(bob.judge(true, ms(t0, 3000)), Some(DecryptionFailed));
        assert!(!bob.pending());
        assert_eq!(bob.judge(true, ms(t0, 3250)), None, "said once");
        // Muted, nothing of his comes: it is taken back, and said again once what he sends
        // after the unmute has failed as long.
        assert_eq!(bob.judge(false, ms(t0, 4000)), Some(New));
        assert_eq!(bob.judge(false, ms(t0, 9000)), None);
        assert_eq!(bob.judge(true, ms(t0, 10_000)), None);
        assert_eq!(bob.judge(true, ms(t0, 12_000)), Some(DecryptionFailed));
        // Another failure is said at once while his frames go on failing.
        bob.report(MissingKey);
        assert_eq!(bob.judge(true, ms(t0, 12_100)), Some(MissingKey));
        // A frame that decrypts clears it at once.
        bob.report(Ok);
        assert_eq!(bob.judge(true, ms(t0, 12_200)), Some(Ok));
    }

    #[test]
    fn a_failure_from_before_a_mute_counts_from_the_unmute() {
        let t0 = Instant::now();
        let mut bob = heard_at(t0);
        bob.report(DecryptionFailed);
        assert_eq!(bob.judge(true, ms(t0, 1000)), None);
        assert_eq!(bob.judge(false, ms(t0, 1005)), None);
        // He unmutes and what he sends still doesn't decrypt: said once it has lasted while live.
        assert_eq!(bob.judge(true, ms(t0, 30_000)), None);
        assert!(bob.pending());
        assert_eq!(bob.judge(true, ms(t0, 31_000)), None);
        assert_eq!(bob.judge(true, ms(t0, 32_000)), Some(DecryptionFailed));
    }

    #[test]
    fn ours_and_a_microphone_in_clear_are_said_at_once() {
        let t0 = Instant::now();
        let mut me = FrameState::new(Ok, true);
        assert_eq!(me.judge(false, t0), Some(Ok));
        me.report(EncryptionState::EncryptionFailed);
        assert_eq!(me.judge(false, t0), Some(EncryptionState::EncryptionFailed));
        let mut eve = FrameState::new(Unencrypted, false);
        assert_eq!(eve.judge(false, t0), Some(Unencrypted));
        assert_eq!(eve.gone(), Some(New), "her track gone, so is the problem");
    }

    #[test]
    fn a_problem_shown_is_taken_back_when_its_track_goes() {
        let t0 = Instant::now();
        let mut bob = heard_at(t0);
        assert_eq!(bob.gone(), None, "nothing to take back");
        bob.report(MissingKey);
        bob.judge(true, ms(t0, 1000));
        assert_eq!(bob.gone(), None, "not shown yet");
        assert_eq!(bob.judge(true, ms(t0, 3000)), Some(MissingKey));
        assert_eq!(bob.gone(), Some(New));
    }
}
