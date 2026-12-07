// The recovery key: 40 random decimal digits (log2(10^40) = 132.9 bits), shown as 8 groups of
// five. It seals the account's backup key; Flux never stores it and can't reset it. Random
// with this much entropy, it needs no slow key derivation, just HKDF.
import { aad, hkdfAesKey, open, seal, utf8 } from "./primitives.js";

export const RECOVERY_KEY_DIGITS = 40;
export const RECOVERY_KEY_BITS = RECOVERY_KEY_DIGITS * Math.log2(10);
const GROUP = 5;
const LABEL = "flux-dm-recovery-v1";

/** 40 uniform digits: each from a random byte below 250 (bytes 250-255 are drawn again). */
export function generateRecoveryKey(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  let digits = "";
  while (digits.length < RECOVERY_KEY_DIGITS) {
    for (const byte of random(new Uint8Array(RECOVERY_KEY_DIGITS))) {
      if (byte < 250 && digits.length < RECOVERY_KEY_DIGITS) digits += String(byte % 10);
    }
  }
  return digits;
}

/** "01234 56789 ..." */
export function formatRecoveryKey(digits: string): string {
  return digits.match(new RegExp(`.{1,${GROUP}}`, "g"))?.join(" ") ?? digits;
}

export function recoveryKeyGroups(digits: string): string[] {
  return formatRecoveryKey(digits).split(" ");
}

export type ParsedRecoveryKey = { ok: true; digits: string } | { ok: false; reason: "empty" | "characters" | "length" };

/** Reads a typed or pasted key: spaces, dashes (any kind) and line breaks are ignored. */
export function parseRecoveryKey(input: string): ParsedRecoveryKey {
  const digits = input.replace(/[\s\-‐-―−]/g, "");
  if (!digits) return { ok: false, reason: "empty" };
  if (!/^\d+$/.test(digits)) return { ok: false, reason: "characters" };
  if (digits.length !== RECOVERY_KEY_DIGITS) return { ok: false, reason: "length" };
  return { ok: true, digits };
}

/** The recovery key doesn't open this sealed backup key. */
export class RecoveryKeyMismatch extends Error {
  constructor() {
    super("That recovery key doesn't match");
  }
}

function wrappingKey(digits: string, userId: string): Promise<CryptoKey> {
  return hkdfAesKey(utf8(digits), LABEL, utf8(userId));
}

/** The backup key sealed by the recovery key: base64(IV || AES-GCM(key, backup key)). */
export async function sealBackupKey(backupKey: Uint8Array, digits: string, userId: string): Promise<string> {
  return seal(await wrappingKey(digits, userId), backupKey, aad(LABEL, userId));
}

export async function openBackupKey(sealedKey: string, digits: string, userId: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return await open(await wrappingKey(digits, userId), sealedKey, aad(LABEL, userId));
  } catch {
    throw new RecoveryKeyMismatch();
  }
}
