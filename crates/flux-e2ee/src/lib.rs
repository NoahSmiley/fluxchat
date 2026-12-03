//! The protocol core of Flux's end-to-end encrypted calls (docs/E2EE.md): one MLS group per
//! call (RFC 9420 via openmls, ciphersuite 0x0001, basic credentials, in-memory state), the
//! per-member frame secrets LiveKit encrypts with, and the call code people compare.
//!
//! Built natively (tests, native callers) and to WASM for the webview
//! (scripts/build-e2ee-wasm.sh, bindings in `wasm.rs`).

mod code;
mod error;
mod identity;
mod member;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use code::call_code;
pub use error::Error;
pub use identity::{fingerprint_of, hex, DeviceIdentity, Fingerprint, FINGERPRINT_LEN};
pub use member::{
    Applied, CallMember, CommitOutput, MemberInfo, Purpose, RejectedAdd, CIPHERSUITE, FRAME_LABEL,
    FRAME_SECRET_LEN,
};
