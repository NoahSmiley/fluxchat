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
//! fails closed, it never goes out in clear.

use std::collections::HashMap;

use livekit::e2ee::key_provider::{KeyProvider, KeyProviderOptions};
use livekit::e2ee::{E2eeOptions, EncryptionType};
use livekit::prelude::Room;
use livekit::webrtc::native::frame_cryptor::EncryptionState as LkEncryptionState;
use serde::Serialize;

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
}

impl Default for FrameKeys {
    fn default() -> Self {
        Self {
            generation: 0,
            provider: KeyProvider::new(provider_options()),
            latest: HashMap::new(),
            send_index: None,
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

    /// Drops every key and the send index: the call is over.
    pub fn reset(&mut self) {
        *self = Self {
            generation: self.generation + 1,
            ..Self::default()
        };
    }

    /// The provider (shared with the room once connected) and the current
    /// generation, for installing a key outside the lock: deriving one costs
    /// a PBKDF2 run.
    pub fn provider(&self) -> (KeyProvider, u64) {
        (self.provider.clone(), self.generation)
    }

    /// Records a key installed through [`Self::provider`], unless the keys
    /// were reset meanwhile.
    pub fn record(&mut self, generation: u64, identity: &str, index: u32, key: Vec<u8>) {
        if generation == self.generation {
            self.latest.insert(identity.to_string(), (index, key));
        }
    }

    /// Our sender switches to the key at `index`: returns the index to point the room's frame
    /// cryptors at ([`apply_send_index`]).
    pub fn set_send_index(&mut self, index: u32) -> Result<i32, VoiceError> {
        check_index(index)?;
        self.send_index = Some(index);
        Ok(self.send_index())
    }

    /// The index our sender uses: the protocol's, or one with no key.
    pub fn send_index(&self) -> i32 {
        self.send_index.map_or(NO_SEND_INDEX, |i| i as i32)
    }

    /// The key to install again for `identity` so libwebrtc tries its keys
    /// once more (installing any key clears its failure count).
    pub fn rearm(&self, identity: &str) -> Option<(KeyProvider, u32, Vec<u8>)> {
        let (index, key) = self.latest.get(identity)?;
        Some((self.provider.clone(), *index, key.clone()))
    }
}

/// Installs `key` for `identity` at `index` (a PBKDF2 derivation: run it off
/// latency-sensitive threads).
pub(crate) fn install(provider: &KeyProvider, identity: &str, index: u32, key: Vec<u8>) {
    let identity = livekit::prelude::ParticipantIdentity(identity.to_string());
    provider.set_key(&identity, index as i32, key);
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
        let keys = FrameKeys::default();
        assert_eq!(keys.send_index(), KEY_RING_SIZE as i32);
        // Every slot of the ring filled: the sender's default still has none.
        let (provider, _) = keys.provider();
        let me = livekit::prelude::ParticipantIdentity("me".into());
        for i in 0..KEY_RING_SIZE {
            install(&provider, "me", i, vec![i as u8; KEY_LEN]);
            assert!(provider.get_key(&me, i as i32).is_some());
        }
        assert!(provider.get_key(&me, keys.send_index()).is_none());
    }

    #[test]
    fn installed_keys_are_kept_per_identity_and_index() {
        let mut keys = FrameKeys::default();
        let (provider, generation) = keys.provider();
        install(&provider, "a", 3, vec![1; KEY_LEN]);
        keys.record(generation, "a", 3, vec![1; KEY_LEN]);
        install(&provider, "a", 4, vec![2; KEY_LEN]);
        keys.record(generation, "a", 4, vec![2; KEY_LEN]);
        let a = livekit::prelude::ParticipantIdentity("a".into());
        let b = livekit::prelude::ParticipantIdentity("b".into());
        // The material is what was given; the old index still holds its key.
        assert_eq!(provider.get_key(&a, 3), Some(vec![1; KEY_LEN]));
        assert_eq!(provider.get_key(&a, 4), Some(vec![2; KEY_LEN]));
        assert_eq!(provider.get_key(&b, 3), None);
        let (_, index, key) = keys.rearm("a").expect("a has keys");
        assert_eq!((index, key), (4, vec![2; KEY_LEN]));
        assert!(keys.rearm("b").is_none());
        assert_eq!(keys.set_send_index(4).unwrap(), 4);
        assert_eq!(keys.send_index(), 4);
        assert!(keys.set_send_index(16).is_err());
    }

    #[test]
    fn a_reset_forgets_the_call() {
        let mut keys = FrameKeys::default();
        let (old, generation) = keys.provider();
        install(&old, "a", 0, vec![1; KEY_LEN]);
        keys.record(generation, "a", 0, vec![1; KEY_LEN]);
        keys.set_send_index(0).unwrap();
        keys.reset();
        let (new, _) = keys.provider();
        let a = livekit::prelude::ParticipantIdentity("a".into());
        assert_eq!(new.get_key(&a, 0), None);
        assert!(keys.rearm("a").is_none());
        assert_eq!(keys.send_index(), KEY_RING_SIZE as i32);
        // A key derived for the old call while it ended is not recorded.
        keys.record(generation, "a", 1, vec![2; KEY_LEN]);
        assert!(keys.rearm("a").is_none());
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
