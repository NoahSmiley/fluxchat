// The backup key sealed with the account's vault key V (docs/E2EE.md, "The password"): each key
// backup version keeps it so, and a computer that has V (from the password, for as long as the
// person is signing in or confirming a change) opens it. V is 32 random bytes, kept as base64url.
// A version sealed with a 0.7 recovery key has no "vault1." prefix: an account still on it moves
// to the vault on a computer that holds its keys (DMKeyAccount.anchor).
import { aad, fromBase64Url, hkdfAesKey, open, seal } from "./primitives.js";

const PREFIX = "vault1.";
const LABEL = "flux-dm-vault-backup-v1";

/** The vault key doesn't open this sealed backup key (another vault's, or a recovery key's seal). */
export class VaultKeyMismatch extends Error {
  constructor() {
    super("That password doesn't open this key backup");
  }
}

/** Whether `sealedKey` is a vault seal (not a 0.7 recovery key's). */
export function isVaultSeal(sealedKey: string): boolean {
  return sealedKey.startsWith(PREFIX);
}

function wrappingKey(vaultKey: string, userId: string): Promise<CryptoKey> {
  const bytes = /^[A-Za-z0-9_-]{43}$/.test(vaultKey) ? fromBase64Url(vaultKey) : null;
  if (!bytes || bytes.length !== 32) throw new VaultKeyMismatch();
  return hkdfAesKey(bytes, LABEL, new TextEncoder().encode(userId));
}

/** "vault1." + base64(IV || AES-GCM(key from V, backup key)). */
export async function sealBackupKey(backupKey: Uint8Array, vaultKey: string, userId: string): Promise<string> {
  return PREFIX + (await seal(await wrappingKey(vaultKey, userId), backupKey, aad(LABEL, userId)));
}

export async function openBackupKey(sealedKey: string, vaultKey: string, userId: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!isVaultSeal(sealedKey)) throw new VaultKeyMismatch();
  try {
    return await open(await wrappingKey(vaultKey, userId), sealedKey.slice(PREFIX.length), aad(LABEL, userId));
  } catch {
    throw new VaultKeyMismatch();
  }
}
