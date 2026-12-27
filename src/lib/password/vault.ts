// The account's DM vault (docs/E2EE.md, "The password"): V, 32 random bytes that seal every key
// backup version's backup key, kept on the server only sealed with the password's unlockKey, so a
// password change reseals V and touches no key backup. The server can't open it; no computer keeps
// V or the unlockKey once it has used them.
import { fromBase64Url, randomBytes, toBase64Url, utf8 } from "@/lib/dm-keys/primitives.js";

type Bytes = Uint8Array<ArrayBuffer>;

const PREFIX = "v1.";
const AAD = "athion-dm-vault-v1";

/** The vault doesn't open with this password (another password's, or not a vault). */
export class VaultMismatch extends Error {
  constructor() {
    super("That password doesn't open your messages");
  }
}

/** A new V, base64url: the string the key backup is sealed with (dm-keys/vault-key.ts). */
export function newVaultKey(): string {
  return toBase64Url(randomBytes(32));
}

async function aesKey(unlockKey: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", unlockKey, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** "v1." + base64url(IV) + "." + base64url(AES-256-GCM(unlockKey, V)). */
export async function sealVault(vaultKey: string, unlockKey: Bytes): Promise<string> {
  const iv = randomBytes(12);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(AAD) }, await aesKey(unlockKey), fromBase64Url(vaultKey));
  return `${PREFIX}${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
}

export async function openVault(vault: string, unlockKey: Bytes): Promise<string> {
  const parts = vault.startsWith(PREFIX) ? vault.slice(PREFIX.length).split(".") : [];
  if (parts.length !== 2) throw new VaultMismatch();
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(parts[0]), additionalData: utf8(AAD) }, await aesKey(unlockKey), fromBase64Url(parts[1]),
    );
    if (opened.byteLength !== 32) throw new VaultMismatch();
    return toBase64Url(new Uint8Array(opened));
  } catch {
    throw new VaultMismatch();
  }
}
