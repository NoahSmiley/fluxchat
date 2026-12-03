/// Everything that can go wrong. Every input comes from an untrusted server, so bad bytes
/// are an ordinary error, never a panic.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("a device identity is 32 bytes")]
    InvalidIdentity,
    #[error("no secure random source")]
    Random,
    #[error("not in a call group")]
    NoGroup,
    #[error("already in a call group")]
    AlreadyInGroup,
    #[error("malformed message: {0}")]
    Malformed(String),
    #[error("expected {0}, got another kind of MLS message")]
    UnexpectedMessage(&'static str),
    #[error("invalid key package: {0}")]
    InvalidKeyPackage(String),
    #[error("key package is for {found:?} but was listed under {listed:?}")]
    IdentityMismatch { listed: String, found: String },
    #[error("unsupported ciphersuite")]
    UnsupportedCiphersuite,
    #[error("{0} is already in the call group")]
    DuplicateMember(String),
    #[error("that device key is already in the call group")]
    DuplicateKey,
    #[error("a member can't commit its own removal")]
    SelfRemoval,
    #[error("unknown purpose {0:?} (voice or screen)")]
    UnknownPurpose(String),
    #[error("could not make the commit: {0}")]
    Commit(String),
    #[error("could not process the commit: {0}")]
    Process(String),
    #[error("the message is not a commit")]
    NotACommit,
    #[error("could not join from the welcome: {0}")]
    Welcome(String),
    #[error("MLS: {0}")]
    Mls(String),
}

/// openmls errors are generic over the storage error and not Clone; keep their text.
pub(crate) fn text(err: impl std::fmt::Debug) -> String {
    format!("{err:?}")
}
