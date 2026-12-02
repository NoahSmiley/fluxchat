// End-to-end encryption on Web Crypto. Identity keys are ECDH P-256. A DM's key, and
// the key that wraps a server's group key, come from the ECDH secret of two identities
// via HKDF-SHA256. Messages and wrapped keys are AES-256-GCM with the 12-byte IV
// prepended, base64-encoded. Every parameter here is part of the stored and wire
// format: changing one makes existing messages and shared keys unreadable.

const ECDH = { name: "ECDH", namedCurve: "P-256" };
const AES_256_GCM = { name: "AES-GCM", length: 256 };
const IV_BYTES = 12;

const DB_NAME = "flux-crypto";
const STORE_NAME = "keys";
const IDENTITY_KEY = "identity";

function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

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

async function deriveAesKey(myPrivate: CryptoKey, theirPublic: CryptoKey, hkdf: {
  salt: string;
  info: string;
  extractable: boolean;
  usages: KeyUsage[];
}): Promise<CryptoKey> {
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: theirPublic }, myPrivate, 256);
  const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(hkdf.salt), info: encoder.encode(hkdf.info) },
    hkdfKey,
    AES_256_GCM,
    hkdf.extractable,
    hkdf.usages,
  );
}

/** Both members of a DM derive the same key from their own private key and the other's public key. */
export function deriveDMKey(myPrivate: CryptoKey, theirPublic: CryptoKey, dmChannelId: string): Promise<CryptoKey> {
  return deriveAesKey(myPrivate, theirPublic, {
    salt: dmChannelId,
    info: "flux-dm",
    extractable: true,
    usages: ["encrypt", "decrypt"],
  });
}

function deriveWrappingKey(myPrivate: CryptoKey, theirPublic: CryptoKey): Promise<CryptoKey> {
  return deriveAesKey(myPrivate, theirPublic, {
    salt: "flux-server-key-wrap",
    info: "flux-wrap",
    extractable: false,
    usages: ["wrapKey", "unwrapKey"],
  });
}

export function generateGroupKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(AES_256_GCM, true, ["encrypt", "decrypt"]);
}

function bufToBase64(buf: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
  return btoa(binary);
}

function base64ToBuf(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
  return buf;
}

/** base64(IV || ciphertext) */
function seal(iv: Uint8Array, ciphertext: ArrayBuffer): string {
  const out = new Uint8Array(iv.length + ciphertext.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ciphertext), iv.length);
  return bufToBase64(out);
}

function unseal(sealed: string) {
  const data = base64ToBuf(sealed);
  return { iv: data.slice(0, IV_BYTES), ciphertext: data.slice(IV_BYTES) };
}

/** Encrypts the group key for one recipient, with a key only the two of you can derive. */
export async function wrapGroupKey(groupKey: CryptoKey, recipientPublic: CryptoKey, myPrivate: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const wrappingKey = await deriveWrappingKey(myPrivate, recipientPublic);
  return seal(iv, await crypto.subtle.wrapKey("raw", groupKey, wrappingKey, { name: "AES-GCM", iv }));
}

export async function unwrapGroupKey(wrapped: string, senderPublic: CryptoKey, myPrivate: CryptoKey): Promise<CryptoKey> {
  const { iv, ciphertext } = unseal(wrapped);
  const wrappingKey = await deriveWrappingKey(myPrivate, senderPublic);
  return crypto.subtle.unwrapKey("raw", ciphertext, wrappingKey, { name: "AES-GCM", iv }, AES_256_GCM, true, ["encrypt", "decrypt"]);
}

export async function encrypt(plaintext: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  return seal(iv, await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)));
}

export async function decrypt(sealed: string, key: CryptoKey): Promise<string> {
  const { iv, ciphertext } = unseal(sealed);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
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

export async function exportKeyAsBase64(key: CryptoKey): Promise<string> {
  return bufToBase64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
}
