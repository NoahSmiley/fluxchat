// Codes people read to each other: the DM safety code (30 digits) and the two linking codes (10).
// Both use the call code's formula (crates/flux-e2ee/src/code.rs), so they look and read alike.
import { concat, sha256, utf8 } from "./primitives.js";

/**
 * `groups` groups of five digits from `input`: group i is the first 5 bytes of
 * SHA-256(input || i) (i as one byte), big-endian, mod 100000, zero-padded; joined by spaces.
 */
export async function digitGroups(input: Uint8Array, groups: number): Promise<string> {
  const out: string[] = [];
  for (let i = 0; i < groups; i++) {
    const digest = await sha256(input, new Uint8Array([i]));
    // 40 bits: exact in a double.
    const value = digest.slice(0, 5).reduce((acc, b) => acc * 256 + b, 0);
    out.push(String(value % 100_000).padStart(5, "0"));
  }
  return out.join(" ");
}

/**
 * The safety code of a conversation: the same on both sides, from both people's ids and
 * current keys (uncompressed points), ordered by user id. It changes when either key changes.
 */
export async function safetyCode(a: { userId: string; key: Uint8Array }, b: { userId: string; key: Uint8Array }): Promise<string> {
  const [first, second] = a.userId < b.userId ? [a, b] : [b, a];
  const input = concat(
    utf8("flux-dm-safety-v1"), new Uint8Array(1),
    utf8(first.userId), new Uint8Array(1), first.key,
    utf8(second.userId), new Uint8Array(1), second.key,
  );
  return digitGroups(await sha256(input), 6);
}

/** The linking code: both temporary keys (new computer's first) and the request id. */
export async function linkCode(newKey: Uint8Array, oldKey: Uint8Array, requestId: string): Promise<string> {
  return digitGroups(await sha256(newKey, oldKey, utf8(requestId)), 2);
}

/**
 * The second linking code, which the old computer shows once the first matched and the person
 * types on the new one: from the same keys and request id, under its own label, so it is never
 * the first code again.
 */
export async function linkConfirmCode(newKey: Uint8Array, oldKey: Uint8Array, requestId: string): Promise<string> {
  return digitGroups(await sha256(utf8("flux-dm-link-confirm-v1"), new Uint8Array(1), newKey, oldKey, utf8(requestId)), 2);
}
