// The call protocol core (crates/flux-e2ee, docs/E2EE.md) for the iPhone app. Implemented in
// crates/flux-e2ee-ffi/src/lib.rs, where the rules at the boundary are: every function returns
// FLUX_OK or an error code with the error's text in `err` when one is passed; bytes handed out
// are the caller's until flux_bytes_free, which wipes them; every FluxBytes passed in to be
// written (an out buffer, `err`) must be empty ({NULL, 0}) or hold bytes from this library, which
// are freed before the new ones go in; a member is used from one thread at a time; after an
// internal error (FLUX_POISONED) a member refuses everything.
#ifndef FLUX_E2EE_H
#define FLUX_E2EE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FLUX_OK 0
#define FLUX_ERROR 1
#define FLUX_INVALID_ARGUMENT 2
#define FLUX_POISONED 3

/// Bytes owned by the library until flux_bytes_free.
typedef struct {
  uint8_t *ptr;
  size_t len;
} FluxBytes;

/// Bytes the caller owns, borrowed for one call. Null with a length of 0 is empty.
typedef struct {
  const uint8_t *ptr;
  size_t len;
} FluxSlice;

/// A proposed add: the user id it is listed under and their KeyPackage (MLSMessage).
typedef struct {
  FluxSlice user_id;
  FluxSlice key_package;
} FluxAdd;

typedef struct FluxCallMember FluxCallMember;

void flux_bytes_free(FluxBytes bytes);

/// A new device identity: the 32-byte Ed25519 seed (secret; it stays on the device).
int32_t flux_identity_generate(FluxBytes *out_seed, FluxBytes *err);
/// 32 lowercase hex digits: the first 16 bytes of SHA-256 of the identity's public key.
int32_t flux_identity_fingerprint(FluxSlice seed, FluxBytes *out_hex, FluxBytes *err);
/// The call code for an epoch authenticator.
int32_t flux_call_code(FluxSlice authenticator, FluxBytes *out_code);

int32_t flux_member_new(FluxSlice seed, FluxSlice user_id, FluxCallMember **out_member, FluxBytes *err);
void flux_member_free(FluxCallMember *member);
int32_t flux_member_fingerprint(FluxCallMember *member, FluxBytes *out_hex);
int32_t flux_member_key_package(FluxCallMember *member, FluxBytes *out, FluxBytes *err);
int32_t flux_member_create_group(FluxCallMember *member, FluxBytes *err);
int32_t flux_member_join(FluxCallMember *member, FluxSlice welcome, uint64_t *out_epoch, FluxBytes *err);
/// out_welcome stays empty when the commit adds nobody. out_rejected: per left-out add, a
/// big-endian u32 length and the user id, then a u32 length and the reason.
int32_t flux_member_commit(FluxCallMember *member, const FluxAdd *adds, size_t add_count,
                           const FluxSlice *removes, size_t remove_count, FluxBytes *out_commit,
                           FluxBytes *out_welcome, FluxBytes *out_rejected, FluxBytes *err);
int32_t flux_member_apply_commit(FluxCallMember *member, FluxSlice commit, bool *out_removed,
                                 uint64_t *out_epoch, FluxBytes *err);
int32_t flux_member_leave_group(FluxCallMember *member);
int32_t flux_member_epoch(FluxCallMember *member, bool *out_in_group, uint64_t *out_epoch);
/// Per member in leaf order: a big-endian u32 length and the user id, then the 16-byte fingerprint.
int32_t flux_member_members(FluxCallMember *member, FluxBytes *out);
/// purpose: 0 voice, 1 screen. Writes 32 bytes to out.
int32_t flux_member_frame_secret(FluxCallMember *member, FluxSlice user_id, uint32_t purpose,
                                 uint8_t *out, FluxBytes *err);
int32_t flux_member_call_code(FluxCallMember *member, FluxBytes *out, FluxBytes *err);

#endif
