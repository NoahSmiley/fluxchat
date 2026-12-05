// DM end-to-end encryption on Web Crypto. Identity keys are ECDH P-256. A DM's key comes
// from the ECDH secret of the two identities via HKDF-SHA256. Messages are AES-256-GCM
// with the 12-byte IV prepended, base64-encoded. Every parameter here is part of the stored
// and wire format: changing one makes existing messages unreadable.
import { settle } from "./e2ee/db.js";

const ECDH = { name: "ECDH", namedCurve: "P-256" };
const IV_BYTES = 12;

const DB_NAME = "flux-crypto";
const STORE_NAME = "keys";
const IDENTITY_KEY = "identity";

async function withKeyStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE_NAME);
  const db = await settle(open);
  try {
    return await settle(run(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)));
  } finally {
    db.close();
  }
}

export function generateKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH, true, ["deriveKey", "deriveBits"]);
}

/** Public keys travel as base64-encoded JWK JSON. */
export async function exportPublicKey(key: CryptoKey): Promise<string> {
  return btoa(JSON.stringify(await crypto.subtle.exportKey("jwk", key)));
}

export function importPublicKey(base64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", JSON.parse(atob(base64)), ECDH, true, []);
}

interface StoredIdentity {
  publicKey: JsonWebKey;
  privateKey: JsonWebKey;
}

export async function storeKeyPair(pair: CryptoKeyPair): Promise<void> {
  const identity: StoredIdentity = {
    publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
  await withKeyStore("readwrite", (store) => store.put(identity, IDENTITY_KEY));
}

export async function loadKeyPair(): Promise<CryptoKeyPair | null> {
  const stored = await withKeyStore<StoredIdentity | undefined>("readonly", (store) => store.get(IDENTITY_KEY));
  if (!stored) return null;
  return {
    publicKey: await crypto.subtle.importKey("jwk", stored.publicKey, ECDH, true, []),
    privateKey: await crypto.subtle.importKey("jwk", stored.privateKey, ECDH, true, ["deriveKey", "deriveBits"]),
  };
}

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
  return btoa(Array.from([...iv, ...new Uint8Array(ciphertext)], (byte) => String.fromCharCode(byte)).join(""));
}

export async function decrypt(sealed: string, key: CryptoKey): Promise<string> {
  const data = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0));
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, IV_BYTES) }, key, data.slice(IV_BYTES));
  return new TextDecoder().decode(plaintext);
}

/** Like decrypt, but returns a placeholder instead of throwing. */
export async function decryptMessage(sealed: string, key: CryptoKey | null): Promise<string> {
  if (!key) return "[encrypted message - key unavailable]";
  try {
    return await decrypt(sealed, key);
  } catch {
    return "[encrypted message - decryption failed]";
  }
}
