// DM message encryption on Web Crypto (docs/E2EE.md, "Direct messages"). A conversation key comes
// from the ECDH secret of two P-256 keys (one of each person's) via HKDF-SHA256. Messages are
// AES-256-GCM with the 12-byte IV prepended, base64-encoded. Every parameter here is part of the
// stored and wire format: changing one makes existing messages unreadable. Which keys exist and
// where they live is src/lib/dm-keys/.
import { fromBase64, toBase64 } from "./e2ee/base64.js";

const IV_BYTES = 12;

/** Both members of a DM derive the same key from their own private key and the other's public key. */
export async function deriveDMKey(myPrivate: CryptoKey, theirPublic: CryptoKey, dmChannelId: string): Promise<CryptoKey> {
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: theirPublic }, myPrivate, 256);
  const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(dmChannelId), info: encoder.encode("flux-dm") },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

/** base64(IV || ciphertext) */
export async function encrypt(plaintext: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return toBase64(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
}

/** Throws when `key` is not the one the message was sealed with. */
export async function decrypt(sealed: string, key: CryptoKey): Promise<string> {
  const data = fromBase64(sealed);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, IV_BYTES) }, key, data.slice(IV_BYTES));
  return new TextDecoder().decode(plaintext);
}
