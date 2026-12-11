// Fast stand-ins for the password's keys, for tests where Argon2 itself isn't the subject: the
// same password and salt always give the same authKey (43 base64url characters) and unlockKey
// (32 bytes), as the real derivation does, in a fraction of the time.
import { toBase64Url } from "@/lib/dm-keys/primitives.js";
import type { PasswordKeys } from "@/lib/password/derive.js";
import { openVault, sealVault } from "@/lib/password/vault.js";

async function digest(label: string, password: string, salt: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${label}:${password}:${salt}`)));
}

export async function fakeKeys(password: string, salt: string): Promise<PasswordKeys> {
  return {
    authKey: toBase64Url(await digest("auth", password, salt)),
    unlockKey: await digest("unlock", password, salt),
  };
}

/** fakeKeys, with athion.me's key's hash besides, as deriveUpgradeKeys gives them. */
export async function fakeUpgradeKeys(password: string, salt: string): Promise<PasswordKeys & { webKeyHash: string }> {
  return { ...(await fakeKeys(password, salt)), webKeyHash: toBase64Url(await digest("web", password, salt)) };
}

/** A salt as Athion serves it: 16 bytes, base64url. */
export const SALT = "AAECAwQFBgcICQoLDA0ODw";
export const KDF = { alg: "argon2id", m: 131072, t: 3, p: 1 } as const;

/** The account's vault holding `vaultKey`, sealed with `password`'s unlockKey. */
export async function vaultFor(vaultKey: string, password: string, salt = SALT): Promise<string> {
  return sealVault(vaultKey, (await fakeKeys(password, salt)).unlockKey);
}

/** What a vault sealed for `password` holds; throws VaultMismatch for any other password. */
export async function openFor(dmVault: string, password: string, salt: string): Promise<string> {
  return openVault(dmVault, (await fakeKeys(password, salt)).unlockKey);
}
