use std::collections::HashSet;

use openmls::prelude::tls_codec::Deserialize as _;
use openmls::prelude::*;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::storage::StorageProvider as _;

use crate::error::text;
use crate::identity::{fingerprint_of, DeviceIdentity, Fingerprint};
use crate::{call_code, Error};

/// MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 (0x0001).
pub const CIPHERSUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

/// MLS exporter label for frame secrets.
pub const FRAME_LABEL: &str = "flux/e2ee/v1/frame";

pub const FRAME_SECRET_LEN: usize = 32;

/// Which LiveKit room a frame key is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Purpose {
    Voice,
    Screen,
}

impl Purpose {
    pub const ALL: [Purpose; 2] = [Purpose::Voice, Purpose::Screen];

    pub fn as_str(self) -> &'static str {
        match self {
            Purpose::Voice => "voice",
            Purpose::Screen => "screen",
        }
    }
}

impl std::str::FromStr for Purpose {
    type Err = Error;

    fn from_str(s: &str) -> Result<Self, Error> {
        match s {
            "voice" => Ok(Purpose::Voice),
            "screen" => Ok(Purpose::Screen),
            other => Err(Error::UnknownPurpose(other.to_owned())),
        }
    }
}

/// A member of the group as everyone in it sees them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberInfo {
    /// The credential identity (the user id). Lossy UTF-8 if a member put something else there.
    pub user_id: String,
    pub fingerprint: Fingerprint,
}

/// An add the server proposed that this member left out of its commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RejectedAdd {
    pub user_id: String,
    pub reason: Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitOutput {
    /// MLSMessage (PrivateMessage) carrying the commit, for `e2ee_commit`.
    pub commit: Vec<u8>,
    /// MLSMessage carrying the Welcome (with the ratchet tree), when the commit adds anyone.
    pub welcome: Option<Vec<u8>>,
    /// Proposed adds left out: their KeyPackage was invalid, not for the user it was listed
    /// under, or for someone (or a device key) already in the group.
    pub rejected: Vec<RejectedAdd>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    /// The commit is merged; the group is at this epoch.
    Advanced { epoch: u64 },
    /// The commit removed this member. The group state is gone.
    Removed,
}

/// This member's own commit for the current epoch, kept until the server says which commit
/// won, so the same proposals asked again get the same commit back.
struct OwnCommit {
    epoch: u64,
    request: (Vec<(String, Vec<u8>)>, Vec<String>),
    output: CommitOutput,
}

/// One device's membership in one call's MLS group (docs/E2EE.md).
pub struct CallMember {
    provider: OpenMlsRustCrypto,
    identity: DeviceIdentity,
    user_id: String,
    credential: CredentialWithKey,
    group: Option<MlsGroup>,
    own_commit: Option<OwnCommit>,
    /// The KeyPackage handed out last and not yet used by a Welcome.
    outstanding_key_package: Option<KeyPackageRef>,
}

impl CallMember {
    pub fn new(identity: DeviceIdentity, user_id: impl Into<String>) -> Self {
        let user_id = user_id.into();
        let credential = CredentialWithKey {
            credential: BasicCredential::new(user_id.as_bytes().to_vec()).into(),
            signature_key: identity.public_key().to_vec().into(),
        };
        Self {
            provider: OpenMlsRustCrypto::default(),
            identity,
            user_id,
            credential,
            group: None,
            own_commit: None,
            outstanding_key_package: None,
        }
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    pub fn identity(&self) -> &DeviceIdentity {
        &self.identity
    }

    /// A fresh KeyPackage (MLSMessage-framed) for `e2ee_key_package` or `e2ee_reset`. Any
    /// earlier one that no Welcome used is forgotten, so only the newest can bring us in.
    pub fn key_package(&mut self) -> Result<Vec<u8>, Error> {
        self.forget_outstanding_key_package();
        let bundle = KeyPackage::builder()
            .build(
                CIPHERSUITE,
                &self.provider,
                &self.identity,
                self.credential.clone(),
            )
            .map_err(|e| Error::Mls(text(e)))?;
        let key_package = bundle.key_package().clone();
        let hash_ref = key_package
            .hash_ref(self.provider.crypto())
            .map_err(|e| Error::Mls(text(e)))?;
        let bytes = MlsMessageOut::from(key_package)
            .to_bytes()
            .map_err(|e| Error::Mls(text(e)))?;
        self.outstanding_key_package = Some(hash_ref);
        Ok(bytes)
    }

    /// Start the call's group alone, at epoch 0 (`e2ee_create`).
    pub fn create_group(&mut self) -> Result<(), Error> {
        if self.group.is_some() {
            return Err(Error::AlreadyInGroup);
        }
        let group = MlsGroup::builder()
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .build(&self.provider, &self.identity, self.credential.clone())
            .map_err(|e| Error::Mls(text(e)))?;
        self.group = Some(group);
        self.own_commit = None;
        Ok(())
    }

    /// Join from a Welcome (`e2ee_welcome`). Returns the epoch joined at. A Welcome that fails
    /// leaves this member as it was, its key package still usable.
    pub fn join(&mut self, welcome: &[u8]) -> Result<u64, Error> {
        if self.group.is_some() {
            return Err(Error::AlreadyInGroup);
        }
        let welcome = match parse(welcome)?.extract() {
            MlsMessageBodyIn::Welcome(welcome) => welcome,
            _ => return Err(Error::UnexpectedMessage("a welcome")),
        };
        if welcome.ciphersuite() != CIPHERSUITE {
            return Err(Error::UnsupportedCiphersuite);
        }
        // openmls deletes the key package as soon as a Welcome names it, before the Welcome
        // is known to be good; put it back if the join fails.
        let saved: Option<(KeyPackageRef, KeyPackageBundle)> =
            self.outstanding_key_package.clone().and_then(|hash_ref| {
                let bundle = self.provider.storage().key_package(&hash_ref).ok()??;
                Some((hash_ref, bundle))
            });
        match self.join_welcome(welcome) {
            Ok(group) => {
                let epoch = group.epoch().as_u64();
                self.group = Some(group);
                self.own_commit = None;
                self.outstanding_key_package = None;
                Ok(epoch)
            }
            Err(e) => {
                if let Some((hash_ref, bundle)) = saved {
                    let _ = self.provider.storage().write_key_package(&hash_ref, &bundle);
                }
                Err(e)
            }
        }
    }

    fn join_welcome(&self, welcome: Welcome) -> Result<MlsGroup, Error> {
        // No ratchet tree passed in: it must come in the Welcome's ratchet_tree extension.
        let staged = StagedWelcome::new_from_welcome(&self.provider, &join_config(), welcome, None)
            .map_err(|e| Error::Welcome(text(e)))?;
        let own_identity = staged
            .own_leaf_node()
            .map(|leaf| leaf.credential().serialized_content());
        if own_identity != Some(self.user_id.as_bytes()) {
            return Err(Error::Welcome("our leaf is not ours".into()));
        }
        staged
            .into_group(&self.provider)
            .map_err(|e| Error::Welcome(text(e)))
    }

    /// Answer `e2ee_proposals`: one commit that removes `removes` and adds `adds` by value.
    ///
    /// Each add's KeyPackage must be valid, for this ciphersuite, and carry the user id it is
    /// listed under; adds that fail, or that would put a user or device key in the group twice,
    /// are left out and reported in `rejected`. Removes of users not in the group are skipped.
    /// Asked again at the same epoch with the same proposals, returns the same commit.
    pub fn commit<U, K, R>(&mut self, adds: &[(U, K)], removes: &[R]) -> Result<CommitOutput, Error>
    where
        U: AsRef<str>,
        K: AsRef<[u8]>,
        R: AsRef<str>,
    {
        let request: (Vec<(String, Vec<u8>)>, Vec<String>) = (
            adds.iter()
                .map(|(u, k)| (u.as_ref().to_owned(), k.as_ref().to_vec()))
                .collect(),
            removes.iter().map(|r| r.as_ref().to_owned()).collect(),
        );
        let group = self.group.as_mut().ok_or(Error::NoGroup)?;
        let epoch = group.epoch().as_u64();
        if let Some(own) = &self.own_commit {
            if own.epoch == epoch && own.request == request && group.pending_commit().is_some() {
                return Ok(own.output.clone());
            }
        }
        if group.pending_commit().is_some() {
            group
                .clear_pending_commit(self.provider.storage())
                .map_err(|e| Error::Mls(text(e)))?;
        }
        self.own_commit = None;

        let mut removed = Vec::new();
        for user in &request.1 {
            if user == &self.user_id {
                return Err(Error::SelfRemoval);
            }
            removed.extend(
                group
                    .members()
                    .filter(|m| m.credential.serialized_content() == user.as_bytes())
                    .map(|m| m.index),
            );
        }
        let mut identities = HashSet::new();
        let mut signature_keys = HashSet::new();
        for m in group.members().filter(|m| !removed.contains(&m.index)) {
            identities.insert(m.credential.serialized_content().to_vec());
            signature_keys.insert(m.signature_key);
        }

        let mut key_packages = Vec::new();
        let mut rejected = Vec::new();
        for (user, bytes) in &request.0 {
            match self.check_add(user, bytes, &identities, &signature_keys) {
                Ok(kp) => {
                    identities.insert(user.as_bytes().to_vec());
                    signature_keys.insert(kp.leaf_node().signature_key().as_slice().to_vec());
                    key_packages.push(kp);
                }
                Err(reason) => rejected.push(RejectedAdd {
                    user_id: user.clone(),
                    reason,
                }),
            }
        }

        let group = self.group.as_mut().ok_or(Error::NoGroup)?;
        let nothing_proposed = key_packages.is_empty() && removed.is_empty();
        let bundle = group
            .commit_builder()
            .propose_removals(removed)
            .propose_adds(key_packages)
            // An empty commit still moves the epoch on, so the server's change completes.
            .force_self_update(nothing_proposed)
            .load_psks(self.provider.storage())
            .map_err(|e| Error::Commit(text(e)))?
            .build(
                self.provider.rand(),
                self.provider.crypto(),
                &self.identity,
                |_| true,
            )
            .map_err(|e| Error::Commit(text(e)))?
            .stage_commit(&self.provider)
            .map_err(|e| Error::Commit(text(e)))?;
        let commit = bundle
            .commit()
            .to_bytes()
            .map_err(|e| Error::Commit(text(e)))?;
        let welcome = match bundle.to_welcome_msg() {
            Some(msg) => Some(msg.to_bytes().map_err(|e| Error::Commit(text(e)))?),
            None => None,
        };
        let output = CommitOutput {
            commit,
            welcome,
            rejected,
        };
        self.own_commit = Some(OwnCommit {
            epoch,
            request,
            output: output.clone(),
        });
        Ok(output)
    }

    fn check_add(
        &self,
        user: &str,
        bytes: &[u8],
        identities: &HashSet<Vec<u8>>,
        signature_keys: &HashSet<Vec<u8>>,
    ) -> Result<KeyPackage, Error> {
        let key_package = match parse(bytes)?.extract() {
            MlsMessageBodyIn::KeyPackage(kp) => kp,
            _ => return Err(Error::UnexpectedMessage("a key package")),
        };
        let key_package = key_package
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|e| Error::InvalidKeyPackage(text(e)))?;
        if key_package.ciphersuite() != CIPHERSUITE {
            return Err(Error::UnsupportedCiphersuite);
        }
        let credential = key_package.leaf_node().credential();
        if credential.credential_type() != CredentialType::Basic {
            return Err(Error::InvalidKeyPackage("not a basic credential".into()));
        }
        let identity = credential.serialized_content();
        if identity != user.as_bytes() {
            return Err(Error::IdentityMismatch {
                listed: user.to_owned(),
                found: String::from_utf8_lossy(identity).into_owned(),
            });
        }
        if identities.contains(identity) {
            return Err(Error::DuplicateMember(user.to_owned()));
        }
        if signature_keys.contains(key_package.leaf_node().signature_key().as_slice()) {
            return Err(Error::DuplicateKey);
        }
        Ok(key_package)
    }

    /// Apply the commit the server accepted (`e2ee_commit`). Our own commit (same bytes) is
    /// merged; otherwise our pending commit, if any, is dropped and the winner processed.
    pub fn apply_commit(&mut self, bytes: &[u8]) -> Result<Applied, Error> {
        let group = self.group.as_mut().ok_or(Error::NoGroup)?;
        let own = self.own_commit.take();
        if group.pending_commit().is_some() {
            if own.as_ref().is_some_and(|own| own.output.commit == bytes) {
                group
                    .merge_pending_commit(&self.provider)
                    .map_err(|e| Error::Process(text(e)))?;
                return Ok(Applied::Advanced {
                    epoch: group.epoch().as_u64(),
                });
            }
            group
                .clear_pending_commit(self.provider.storage())
                .map_err(|e| Error::Mls(text(e)))?;
        }

        let message = parse(bytes)?
            .try_into_protocol_message()
            .map_err(|_| Error::NotACommit)?;
        let processed = group
            .process_message(&self.provider, message)
            .map_err(|e| Error::Process(text(e)))?;
        let staged = match processed.into_content() {
            ProcessedMessageContent::StagedCommitMessage(staged) => staged,
            _ => return Err(Error::NotACommit),
        };
        let removed = staged.self_removed();
        group
            .merge_staged_commit(&self.provider, *staged)
            .map_err(|e| Error::Process(text(e)))?;
        if removed {
            self.drop_group();
            return Ok(Applied::Removed);
        }
        Ok(Applied::Advanced {
            epoch: group.epoch().as_u64(),
        })
    }

    /// Forget the group (after a reset, or when leaving). A new key package and a Welcome, or
    /// `create_group`, bring this member back.
    pub fn leave_group(&mut self) {
        self.drop_group();
    }

    pub fn in_group(&self) -> bool {
        self.group.is_some()
    }

    pub fn epoch(&self) -> Option<u64> {
        self.group.as_ref().map(|g| g.epoch().as_u64())
    }

    /// The group's members in leaf order, this member included. Empty when not in a group.
    pub fn members(&self) -> Vec<MemberInfo> {
        let Some(group) = &self.group else {
            return Vec::new();
        };
        group
            .members()
            .map(|m| MemberInfo {
                user_id: String::from_utf8_lossy(m.credential.serialized_content()).into_owned(),
                fingerprint: fingerprint_of(&m.signature_key),
            })
            .collect()
    }

    /// MLS-Exporter("flux/e2ee/v1/frame", UTF8(purpose) || 0x00 || UTF8(user_id), 32).
    pub fn frame_secret(
        &self,
        user_id: &str,
        purpose: Purpose,
    ) -> Result<[u8; FRAME_SECRET_LEN], Error> {
        let group = self.group.as_ref().ok_or(Error::NoGroup)?;
        let mut context = Vec::with_capacity(purpose.as_str().len() + 1 + user_id.len());
        context.extend_from_slice(purpose.as_str().as_bytes());
        context.push(0);
        context.extend_from_slice(user_id.as_bytes());
        let secret = group
            .export_secret(self.provider.crypto(), FRAME_LABEL, &context, FRAME_SECRET_LEN)
            .map_err(|e| Error::Mls(text(e)))?;
        secret.try_into().map_err(|_| Error::Mls("exporter length".into()))
    }

    /// The call code for the current epoch (docs/E2EE.md, "Call code").
    pub fn call_code(&self) -> Result<String, Error> {
        let group = self.group.as_ref().ok_or(Error::NoGroup)?;
        Ok(call_code(group.epoch_authenticator().as_slice()))
    }

    fn drop_group(&mut self) {
        if let Some(mut group) = self.group.take() {
            // Only clears in-memory state; nothing to do if it fails.
            let _ = group.delete(self.provider.storage());
        }
        self.own_commit = None;
    }

    fn forget_outstanding_key_package(&mut self) {
        if let Some(hash_ref) = self.outstanding_key_package.take() {
            let _ = self.provider.storage().delete_key_package(&hash_ref);
        }
    }
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .use_ratchet_tree_extension(true)
        .build()
}

fn parse(bytes: &[u8]) -> Result<MlsMessageIn, Error> {
    MlsMessageIn::tls_deserialize_exact(bytes).map_err(|e| Error::Malformed(text(e)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every app version in a call must derive the same frame keys: the secret is
    /// MLS-Exporter("flux/e2ee/v1/frame", purpose || 0x00 || user id, 32), as docs/E2EE.md has it.
    #[test]
    fn frame_secrets_use_the_documented_exporter_input() {
        let mut m = CallMember::new(DeviceIdentity::generate().unwrap(), "alice");
        m.create_group().unwrap();
        let group = m.group.as_ref().unwrap();
        for (purpose, context) in [(Purpose::Voice, "voice\0bob"), (Purpose::Screen, "screen\0bob")] {
            let label = "flux/e2ee/v1/frame";
            let expected = group.export_secret(m.provider.crypto(), label, context.as_bytes(), 32);
            assert_eq!(m.frame_secret("bob", purpose).unwrap().to_vec(), expected.unwrap());
        }
    }
}
