//! The call protocol core (crates/flux-e2ee, docs/E2EE.md) behind a C interface, for the iPhone
//! app: the same MLS member, frame secrets and call code the desktop app runs as WASM, so both
//! speak the protocol byte for byte. The declarations are in `include/flux_e2ee.h`; FluxKit's
//! `FluxCall` wraps them (ios/FluxKit/Sources/FluxCall/CallMember.swift).
//!
//! The rules at the boundary:
//!
//! - Every function returns `FLUX_OK` or an error code, with the error's text in `err` (UTF-8)
//!   when the caller passes one. Bytes from the server are untrusted, so bad bytes are an
//!   ordinary error.
//! - A panic never crosses into Swift: it is caught here, and the member it happened in refuses
//!   everything after it (`FLUX_POISONED`), so a call fails closed rather than going on with state
//!   that may be half changed.
//! - Bytes handed out (`FluxBytes`) are the caller's until it passes them to `flux_bytes_free`,
//!   which wipes them before freeing: a seed and the frame secrets pass through these buffers.
//! - Every `FluxBytes` the caller passes to be written (an out buffer, `err`) must be empty (null,
//!   0) or hold bytes from this library: what it holds is freed (and wiped) before the new bytes
//!   go in, so passing the same one twice leaks nothing.
//! - A member is used from one thread at a time (the Swift side serialises every call).

use std::panic::{catch_unwind, AssertUnwindSafe};

use flux_e2ee::{
    call_code, hex, Applied, CallMember, DeviceIdentity, Error, Purpose, FRAME_SECRET_LEN,
};
use zeroize::Zeroize;

pub const FLUX_OK: i32 = 0;
/// The protocol core refused (bad bytes, wrong state); `err` says why.
pub const FLUX_ERROR: i32 = 1;
/// A pointer or length the interface doesn't take (a null pointer with a length, an unknown
/// purpose).
pub const FLUX_INVALID_ARGUMENT: i32 = 2;
/// Something panicked; the member is unusable from now on.
pub const FLUX_POISONED: i32 = 3;

/// Bytes owned by this library until `flux_bytes_free`.
#[repr(C)]
pub struct FluxBytes {
    pub ptr: *mut u8,
    pub len: usize,
}

impl FluxBytes {
    const EMPTY: FluxBytes = FluxBytes {
        ptr: std::ptr::null_mut(),
        len: 0,
    };

    fn from_vec(bytes: Vec<u8>) -> Self {
        let mut boxed = bytes.into_boxed_slice();
        let len = boxed.len();
        let ptr = boxed.as_mut_ptr();
        std::mem::forget(boxed);
        FluxBytes { ptr, len }
    }
}

/// Bytes the caller owns, borrowed for the length of one call.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct FluxSlice {
    pub ptr: *const u8,
    pub len: usize,
}

/// One proposed add: the user id it is listed under and their KeyPackage (MLSMessage).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct FluxAdd {
    pub user_id: FluxSlice,
    pub key_package: FluxSlice,
}

/// One device's member of one call's MLS group.
pub struct FluxCallMember {
    inner: CallMember,
    poisoned: bool,
}

enum Failure {
    Core(Error),
    Argument(&'static str),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        Failure::Core(e)
    }
}

type Outcome<T> = Result<T, Failure>;

/// # Safety
/// `slice` must be null with length 0, or point to `len` readable bytes for the call.
unsafe fn read<'a>(slice: FluxSlice) -> Outcome<&'a [u8]> {
    if slice.len == 0 {
        return Ok(&[]);
    }
    if slice.ptr.is_null() {
        return Err(Failure::Argument("a null pointer with a length"));
    }
    Ok(std::slice::from_raw_parts(slice.ptr, slice.len))
}

/// # Safety
/// As for [`read`]; the bytes must be UTF-8 to be read as text.
unsafe fn read_str<'a>(slice: FluxSlice) -> Outcome<&'a str> {
    std::str::from_utf8(read(slice)?).map_err(|_| Failure::Argument("text that is not UTF-8"))
}

/// Puts `bytes` in `slot`, freeing what it held first.
///
/// # Safety
/// `slot` must point to a writable `FluxBytes` that is empty or holds bytes from this library.
unsafe fn put(slot: *mut FluxBytes, bytes: Vec<u8>) {
    flux_bytes_free(std::ptr::replace(slot, FluxBytes::EMPTY));
    *slot = FluxBytes::from_vec(bytes);
}

/// Writes `text` to `err` if the caller asked for it.
///
/// # Safety
/// `err` must be null or point to a writable `FluxBytes` that is empty or holds bytes from this
/// library.
unsafe fn report(err: *mut FluxBytes, text: String) {
    if !err.is_null() {
        put(err, text.into_bytes());
    }
}

/// Runs `body`, turning its failure (or a panic) into a code and the error's text.
///
/// # Safety
/// `err` must be null or point to a writable `FluxBytes`.
unsafe fn run(err: *mut FluxBytes, body: impl FnOnce() -> Outcome<()>) -> i32 {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(Ok(())) => FLUX_OK,
        Ok(Err(Failure::Core(e))) => {
            report(err, e.to_string());
            FLUX_ERROR
        }
        Ok(Err(Failure::Argument(what))) => {
            report(err, format!("invalid argument: {what}"));
            FLUX_INVALID_ARGUMENT
        }
        Err(_) => {
            report(err, "internal error".into());
            FLUX_POISONED
        }
    }
}

/// Runs `body` on a member that hasn't panicked, and poisons it if `body` does.
///
/// # Safety
/// `member` must be a live pointer from `flux_member_new`; `err` as for [`run`].
unsafe fn with_member(
    member: *mut FluxCallMember,
    err: *mut FluxBytes,
    body: impl FnOnce(&mut CallMember) -> Outcome<()>,
) -> i32 {
    if member.is_null() {
        report(err, "invalid argument: no member".into());
        return FLUX_INVALID_ARGUMENT;
    }
    let member = &mut *member;
    if member.poisoned {
        report(
            err,
            "the call's encryption stopped after an internal error".into(),
        );
        return FLUX_POISONED;
    }
    let code = run(err, || body(&mut member.inner));
    if code == FLUX_POISONED {
        member.poisoned = true;
    }
    code
}

fn put_len(out: &mut Vec<u8>, len: usize) {
    // Everything listed is far below 4 GiB (user ids, error texts).
    out.extend_from_slice(&(len as u32).to_be_bytes());
}

/// Frees bytes this library handed out, wiping them first.
///
/// # Safety
/// `bytes` must come from this library and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn flux_bytes_free(bytes: FluxBytes) {
    if bytes.ptr.is_null() {
        return;
    }
    let mut boxed = Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes.ptr, bytes.len));
    boxed.zeroize();
    drop(boxed);
}

/// A new device identity: the 32-byte Ed25519 seed to keep on the device (secret).
///
/// # Safety
/// `out_seed` must point to a writable `FluxBytes`; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_identity_generate(
    out_seed: *mut FluxBytes,
    err: *mut FluxBytes,
) -> i32 {
    run(err, || {
        if out_seed.is_null() {
            return Err(Failure::Argument("no place for the seed"));
        }
        let identity = DeviceIdentity::generate()?;
        put(out_seed, identity.to_bytes());
        Ok(())
    })
}

/// The fingerprint of a device identity: the first 16 bytes of SHA-256 of its public key, as 32
/// lowercase hex digits.
///
/// # Safety
/// `seed` must be readable; `out_hex` writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_identity_fingerprint(
    seed: FluxSlice,
    out_hex: *mut FluxBytes,
    err: *mut FluxBytes,
) -> i32 {
    run(err, || {
        if out_hex.is_null() {
            return Err(Failure::Argument("no place for the fingerprint"));
        }
        let identity = DeviceIdentity::from_bytes(read(seed)?)?;
        put(out_hex, hex(&identity.fingerprint()).into_bytes());
        Ok(())
    })
}

/// The call code for an epoch authenticator (docs/E2EE.md, "Call code"), for known-answer tests.
///
/// # Safety
/// `authenticator` must be readable; `out_code` writable.
#[no_mangle]
pub unsafe extern "C" fn flux_call_code(authenticator: FluxSlice, out_code: *mut FluxBytes) -> i32 {
    run(std::ptr::null_mut(), || {
        if out_code.is_null() {
            return Err(Failure::Argument("no place for the code"));
        }
        put(out_code, call_code(read(authenticator)?).into_bytes());
        Ok(())
    })
}

/// A member for `user_id` (their LiveKit identity) signing with the device identity `seed`.
///
/// # Safety
/// `seed` and `user_id` must be readable; `out_member` writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_new(
    seed: FluxSlice,
    user_id: FluxSlice,
    out_member: *mut *mut FluxCallMember,
    err: *mut FluxBytes,
) -> i32 {
    run(err, || {
        if out_member.is_null() {
            return Err(Failure::Argument("no place for the member"));
        }
        let identity = DeviceIdentity::from_bytes(read(seed)?)?;
        let user_id = read_str(user_id)?;
        let member = Box::new(FluxCallMember {
            inner: CallMember::new(identity, user_id),
            poisoned: false,
        });
        *out_member = Box::into_raw(member);
        Ok(())
    })
}

/// Drops a member and everything of its group.
///
/// # Safety
/// `member` must come from `flux_member_new` and not have been freed (null is ignored).
#[no_mangle]
pub unsafe extern "C" fn flux_member_free(member: *mut FluxCallMember) {
    if !member.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(|| drop(Box::from_raw(member))));
    }
}

/// This member's device fingerprint, 32 lowercase hex digits.
///
/// # Safety
/// `member` live; `out_hex` writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_fingerprint(
    member: *mut FluxCallMember,
    out_hex: *mut FluxBytes,
) -> i32 {
    with_member(member, std::ptr::null_mut(), |m| {
        if out_hex.is_null() {
            return Err(Failure::Argument("no place for the fingerprint"));
        }
        put(out_hex, hex(&m.identity().fingerprint()).into_bytes());
        Ok(())
    })
}

/// A fresh KeyPackage (MLSMessage) for `e2ee_key_package` or `e2ee_reset`.
///
/// # Safety
/// `member` live; `out` writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_key_package(
    member: *mut FluxCallMember,
    out: *mut FluxBytes,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out.is_null() {
            return Err(Failure::Argument("no place for the key package"));
        }
        put(out, m.key_package()?);
        Ok(())
    })
}

/// Starts the call's group alone at epoch 0 (`e2ee_create`).
///
/// # Safety
/// `member` live; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_create_group(
    member: *mut FluxCallMember,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| Ok(m.create_group()?))
}

/// Joins from a Welcome (`e2ee_welcome`); `out_epoch` gets the epoch joined at.
///
/// # Safety
/// `member` live; `welcome` readable; `out_epoch` writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_join(
    member: *mut FluxCallMember,
    welcome: FluxSlice,
    out_epoch: *mut u64,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out_epoch.is_null() {
            return Err(Failure::Argument("no place for the epoch"));
        }
        *out_epoch = m.join(read(welcome)?)?;
        Ok(())
    })
}

/// Answers `e2ee_proposals` (docs/E2EE.md): one commit removing `removes` and adding `adds`.
///
/// `out_welcome` stays empty (null, 0) when the commit adds nobody. `out_rejected` lists the adds
/// left out, each as a big-endian u32 length and the user id, then a u32 length and the reason.
///
/// # Safety
/// `member` live; `adds` and `removes` readable arrays of their counts (null with a count of 0);
/// every out pointer writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_commit(
    member: *mut FluxCallMember,
    adds: *const FluxAdd,
    add_count: usize,
    removes: *const FluxSlice,
    remove_count: usize,
    out_commit: *mut FluxBytes,
    out_welcome: *mut FluxBytes,
    out_rejected: *mut FluxBytes,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out_commit.is_null() || out_welcome.is_null() || out_rejected.is_null() {
            return Err(Failure::Argument("no place for the commit"));
        }
        if (adds.is_null() && add_count > 0) || (removes.is_null() && remove_count > 0) {
            return Err(Failure::Argument("a null list with a count"));
        }
        let mut parsed: Vec<(String, Vec<u8>)> = Vec::with_capacity(add_count);
        for i in 0..add_count {
            let add = *adds.add(i);
            // A user id that isn't text can't match any credential: the core rejects the add.
            let user = String::from_utf8_lossy(read(add.user_id)?).into_owned();
            parsed.push((user, read(add.key_package)?.to_vec()));
        }
        let mut removed: Vec<String> = Vec::with_capacity(remove_count);
        for i in 0..remove_count {
            removed.push(String::from_utf8_lossy(read(*removes.add(i))?).into_owned());
        }
        let out = m.commit(&parsed, &removed)?;
        let mut rejected = Vec::new();
        for r in &out.rejected {
            put_len(&mut rejected, r.user_id.len());
            rejected.extend_from_slice(r.user_id.as_bytes());
            let reason = r.reason.to_string();
            put_len(&mut rejected, reason.len());
            rejected.extend_from_slice(reason.as_bytes());
        }
        put(out_commit, out.commit);
        match out.welcome {
            Some(welcome) => put(out_welcome, welcome),
            None => flux_bytes_free(std::ptr::replace(out_welcome, FluxBytes::EMPTY)),
        }
        put(out_rejected, rejected);
        Ok(())
    })
}

/// Applies the commit the server accepted (`e2ee_commit`). `out_removed` is true when it took
/// this member out (the group is gone); otherwise `out_epoch` is the new epoch.
///
/// # Safety
/// `member` live; `commit` readable; out pointers writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_apply_commit(
    member: *mut FluxCallMember,
    commit: FluxSlice,
    out_removed: *mut bool,
    out_epoch: *mut u64,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out_removed.is_null() || out_epoch.is_null() {
            return Err(Failure::Argument("no place for the result"));
        }
        match m.apply_commit(read(commit)?)? {
            Applied::Advanced { epoch } => {
                *out_removed = false;
                *out_epoch = epoch;
            }
            Applied::Removed => {
                *out_removed = true;
                *out_epoch = 0;
            }
        }
        Ok(())
    })
}

/// Forgets the group (before `e2ee_reset`, or when leaving).
///
/// # Safety
/// `member` live.
#[no_mangle]
pub unsafe extern "C" fn flux_member_leave_group(member: *mut FluxCallMember) -> i32 {
    with_member(member, std::ptr::null_mut(), |m| {
        m.leave_group();
        Ok(())
    })
}

/// Whether the member is in a group; `out_epoch` gets its epoch when it is.
///
/// # Safety
/// `member` live; `out_in_group` and `out_epoch` writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_epoch(
    member: *mut FluxCallMember,
    out_in_group: *mut bool,
    out_epoch: *mut u64,
) -> i32 {
    with_member(member, std::ptr::null_mut(), |m| {
        if out_in_group.is_null() || out_epoch.is_null() {
            return Err(Failure::Argument("no place for the epoch"));
        }
        let epoch = m.epoch();
        *out_in_group = epoch.is_some();
        *out_epoch = epoch.unwrap_or(0);
        Ok(())
    })
}

/// The group's members in leaf order, this member included: for each, a big-endian u32 length
/// and the user id, then the 16-byte fingerprint. Empty when not in a group.
///
/// # Safety
/// `member` live; `out` writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_members(
    member: *mut FluxCallMember,
    out: *mut FluxBytes,
) -> i32 {
    with_member(member, std::ptr::null_mut(), |m| {
        if out.is_null() {
            return Err(Failure::Argument("no place for the members"));
        }
        let mut list = Vec::new();
        for info in m.members() {
            put_len(&mut list, info.user_id.len());
            list.extend_from_slice(info.user_id.as_bytes());
            list.extend_from_slice(&info.fingerprint);
        }
        put(out, list);
        Ok(())
    })
}

/// The 32-byte frame secret for `user_id` in the voice (`purpose` 0) or screen (1) room at the
/// current epoch, written to `out` (32 writable bytes).
///
/// # Safety
/// `member` live; `user_id` readable; `out` 32 writable bytes; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_frame_secret(
    member: *mut FluxCallMember,
    user_id: FluxSlice,
    purpose: u32,
    out: *mut u8,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out.is_null() {
            return Err(Failure::Argument("no place for the secret"));
        }
        let purpose = match purpose {
            0 => Purpose::Voice,
            1 => Purpose::Screen,
            _ => return Err(Failure::Argument("purpose is 0 (voice) or 1 (screen)")),
        };
        let mut secret = m.frame_secret(read_str(user_id)?, purpose)?;
        std::ptr::copy_nonoverlapping(secret.as_ptr(), out, FRAME_SECRET_LEN);
        secret.zeroize();
        Ok(())
    })
}

/// The call code for the current epoch: 30 digits in six groups of five.
///
/// # Safety
/// `member` live; `out` writable; `err` null or writable.
#[no_mangle]
pub unsafe extern "C" fn flux_member_call_code(
    member: *mut FluxCallMember,
    out: *mut FluxBytes,
    err: *mut FluxBytes,
) -> i32 {
    with_member(member, err, |m| {
        if out.is_null() {
            return Err(Failure::Argument("no place for the code"));
        }
        put(out, m.call_code()?.into_bytes());
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice(bytes: &[u8]) -> FluxSlice {
        FluxSlice {
            ptr: bytes.as_ptr(),
            len: bytes.len(),
        }
    }

    unsafe fn take(bytes: FluxBytes) -> Vec<u8> {
        let copy = if bytes.ptr.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(bytes.ptr, bytes.len).to_vec()
        };
        flux_bytes_free(bytes);
        copy
    }

    unsafe fn member(user: &str) -> *mut FluxCallMember {
        let mut seed = FluxBytes::EMPTY;
        assert_eq!(
            flux_identity_generate(&mut seed, std::ptr::null_mut()),
            FLUX_OK
        );
        let seed = take(seed);
        let mut m = std::ptr::null_mut();
        assert_eq!(
            flux_member_new(
                slice(&seed),
                slice(user.as_bytes()),
                &mut m,
                std::ptr::null_mut()
            ),
            FLUX_OK
        );
        m
    }

    /// Two members through the C interface reach the same epoch, code and frame secrets.
    #[test]
    fn two_members_agree() {
        unsafe {
            let (a, b) = (member("alice"), member("bob"));
            assert_eq!(flux_member_create_group(a, std::ptr::null_mut()), FLUX_OK);
            let mut kp = FluxBytes::EMPTY;
            assert_eq!(
                flux_member_key_package(b, &mut kp, std::ptr::null_mut()),
                FLUX_OK
            );
            let kp = take(kp);
            let add = FluxAdd {
                user_id: slice(b"bob"),
                key_package: slice(&kp),
            };
            let (mut commit, mut welcome, mut rejected) =
                (FluxBytes::EMPTY, FluxBytes::EMPTY, FluxBytes::EMPTY);
            let code = flux_member_commit(
                a,
                &add,
                1,
                std::ptr::null(),
                0,
                &mut commit,
                &mut welcome,
                &mut rejected,
                std::ptr::null_mut(),
            );
            assert_eq!(code, FLUX_OK);
            let (commit, welcome) = (take(commit), take(welcome));
            assert!(take(rejected).is_empty());
            let (mut removed, mut epoch) = (true, 0);
            assert_eq!(
                flux_member_apply_commit(
                    a,
                    slice(&commit),
                    &mut removed,
                    &mut epoch,
                    std::ptr::null_mut()
                ),
                FLUX_OK
            );
            assert!(!removed);
            assert_eq!(epoch, 1);
            let mut joined = 0;
            assert_eq!(
                flux_member_join(b, slice(&welcome), &mut joined, std::ptr::null_mut()),
                FLUX_OK
            );
            assert_eq!(joined, 1);
            let codes: Vec<Vec<u8>> = [a, b]
                .iter()
                .map(|&m| {
                    let mut out = FluxBytes::EMPTY;
                    assert_eq!(
                        flux_member_call_code(m, &mut out, std::ptr::null_mut()),
                        FLUX_OK
                    );
                    take(out)
                })
                .collect();
            assert_eq!(codes[0], codes[1]);
            for purpose in [0, 1] {
                let (mut sa, mut sb) = ([0u8; 32], [0u8; 32]);
                assert_eq!(
                    flux_member_frame_secret(
                        a,
                        slice(b"bob"),
                        purpose,
                        sa.as_mut_ptr(),
                        std::ptr::null_mut()
                    ),
                    FLUX_OK
                );
                assert_eq!(
                    flux_member_frame_secret(
                        b,
                        slice(b"bob"),
                        purpose,
                        sb.as_mut_ptr(),
                        std::ptr::null_mut()
                    ),
                    FLUX_OK
                );
                assert_eq!(sa, sb);
            }
            let mut members = FluxBytes::EMPTY;
            assert_eq!(flux_member_members(b, &mut members), FLUX_OK);
            assert_eq!(
                take(members).len(),
                2 * (4 + 16) + "alice".len() + "bob".len()
            );
            flux_member_free(a);
            flux_member_free(b);
        }
    }

    #[test]
    fn bad_input_is_an_error_not_a_crash() {
        unsafe {
            let m = member("carol");
            let mut err = FluxBytes::EMPTY;
            let mut epoch = 0;
            assert_eq!(
                flux_member_join(m, slice(b"not a welcome"), &mut epoch, &mut err),
                FLUX_ERROR
            );
            assert!(!take(err).is_empty());
            let mut err = FluxBytes::EMPTY;
            let null = FluxSlice {
                ptr: std::ptr::null(),
                len: 3,
            };
            assert_eq!(
                flux_member_join(m, null, &mut epoch, &mut err),
                FLUX_INVALID_ARGUMENT
            );
            take(err);
            let mut out = [0u8; 32];
            let mut err = FluxBytes::EMPTY;
            assert_eq!(
                flux_member_frame_secret(m, slice(b"x"), 7, out.as_mut_ptr(), &mut err),
                FLUX_INVALID_ARGUMENT
            );
            take(err);
            flux_member_free(m);
        }
    }

    /// An error slot used twice holds the second error; the first is freed, not leaked.
    #[test]
    fn a_reused_error_slot_is_freed_first() {
        unsafe {
            let m = member("dave");
            let mut err = FluxBytes::EMPTY;
            let mut epoch = 0;
            assert_eq!(
                flux_member_join(m, slice(b"one"), &mut epoch, &mut err),
                FLUX_ERROR
            );
            let first = err.ptr;
            assert!(!first.is_null());
            assert_eq!(
                flux_member_join(m, slice(b"two"), &mut epoch, &mut err),
                FLUX_ERROR
            );
            assert!(!err.ptr.is_null() && err.len > 0);
            take(err);
            flux_member_free(m);
        }
    }

    #[test]
    fn known_call_code() {
        unsafe {
            let auth: Vec<u8> = (0u8..32).collect();
            let mut out = FluxBytes::EMPTY;
            assert_eq!(flux_call_code(slice(&auth), &mut out), FLUX_OK);
            assert_eq!(take(out), b"97037 54593 04436 82166 47746 11492");
        }
    }
}
