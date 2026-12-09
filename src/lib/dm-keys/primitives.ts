// Building blocks of DM key backups, linking and re-sharing (docs/E2EE.md, "Direct messages"):
// P-256 keys as JWKs and their ids, AES-256-GCM with associated data, HKDF-SHA-256. Every
// label, separator and layout here is part of a stored or wire format.
import { fromBase64 as decodeBase64, toBase64 } from "@/lib/e2ee/base64.js";

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const IV_BYTES = 12;
const encoder = new TextEncoder();

type Bytes = Uint8Array<ArrayBuffer>;

export const utf8 = (text: string): Bytes => encoder.encode(text);

export const fromBase64 = (text: string): Bytes => decodeBase64(text) as Bytes;

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function fromBase64Url(text: string): Bytes {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return fromBase64(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(...parts: Uint8Array[]): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", concat(...parts)));
}

export function randomBytes(n: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** Associated data: the parts as UTF-8, each followed by a zero byte. */
export function aad(...parts: (string | number)[]): Bytes {
  return concat(...parts.flatMap((p) => [utf8(String(p)), new Uint8Array(1)]));
}

/** A P-256 key pair as JWKs, the form keys are stored and backed up in. */
export interface KeyPairJwk {
  publicKey: JsonWebKey;
  privateKey: JsonWebKey;
}

export function generateEcdhPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH, true, ["deriveKey", "deriveBits"]);
}

/**
 * One of this computer's own keys: the public half as a JWK, the private half a CryptoKey that
 * can't be exported, so script that runs in the page can use it while it runs but not take it.
 */
export interface DeviceKeyPair {
  publicKey: JsonWebKey;
  privateKey: CryptoKey;
}

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNATURE = { name: "ECDSA", hash: "SHA-256" } as const;

/** This computer's key that receives backup keys (ring.ts sealForDevice). */
export async function generateDeviceKey(): Promise<DeviceKeyPair> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ["deriveKey", "deriveBits"]);
  return { publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey), privateKey: pair.privateKey };
}

/** This computer's key that signs the backup versions it writes (versions.ts). */
export async function generateSigningKey(): Promise<DeviceKeyPair> {
  const pair = await crypto.subtle.generateKey(ECDSA, false, ["sign", "verify"]);
  return { publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey), privateKey: pair.privateKey };
}

/** A device key kept as a JWK before, made one that can't be exported. */
export function importDevicePrivate(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, ECDH, false, ["deriveKey", "deriveBits"]);
}

/** An ECDSA P-256 / SHA-256 signature, base64 of r || s. */
export async function sign(privateKey: CryptoKey, data: Uint8Array): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.sign(SIGNATURE, privateKey, concat(data))));
}

export async function verify(publicKey: JsonWebKey, signature: string, data: Uint8Array): Promise<boolean> {
  try {
    const { kty, crv, x, y } = publicKey;
    const key = await crypto.subtle.importKey("jwk", { kty, crv, x, y }, ECDSA, false, ["verify"]);
    return await crypto.subtle.verify(SIGNATURE, key, fromBase64(signature), concat(data));
  } catch {
    return false;
  }
}

/**
 * Whether a stored key pair's private half belongs to its public half: an agreement with a
 * temporary key comes out the same from either side only if it does.
 */
export async function pairMatches(pair: KeyPairJwk): Promise<boolean> {
  try {
    const temporary = await generateEcdhPair();
    const ours = await ecdh(await importPrivate(pair.privateKey), temporary.publicKey);
    const theirs = await ecdh(temporary.privateKey, await importPublic(pair.publicKey));
    return ours.length === theirs.length && ours.every((v, i) => v === theirs[i]);
  } catch {
    return false;
  }
}

export async function exportPair(pair: CryptoKeyPair): Promise<KeyPairJwk> {
  return {
    publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

export function importPrivate(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, ECDH, true, ["deriveKey", "deriveBits"]);
}

export function importPublic(jwk: JsonWebKey): Promise<CryptoKey> {
  const { kty, crv, x, y } = jwk;
  return crypto.subtle.importKey("jwk", { kty, crv, x, y }, ECDH, true, []);
}

/** The public key as the uncompressed point: 0x04, x, y (65 bytes). */
export async function rawPublic(key: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export function importRawPublic(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", concat(raw), ECDH, true, []);
}

/** A key's id: base64url of SHA-256 over its point (x, y), the same however the JWK is written. */
export async function keyId(publicKey: JsonWebKey): Promise<string> {
  if (!publicKey.x || !publicKey.y) throw new Error("not an EC public key");
  return toBase64Url(await sha256(fromBase64Url(publicKey.x), fromBase64Url(publicKey.y)));
}

/** A public key as the server stores it: base64 of the JWK's JSON (src/lib/crypto.ts). */
export function parseWireKey(wire: string): JsonWebKey | null {
  try {
    const jwk: unknown = JSON.parse(atob(wire));
    if (typeof jwk !== "object" || jwk === null) return null;
    const { kty, crv, x, y } = jwk as JsonWebKey;
    return kty === "EC" && crv === "P-256" && typeof x === "string" && typeof y === "string" ? { kty, crv, x, y } : null;
  } catch {
    return null;
  }
}

export const toWireKey = (publicKey: JsonWebKey): string => {
  const { kty, crv, x, y } = publicKey;
  return btoa(JSON.stringify({ kty, crv, x, y }));
};

export async function ecdh(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
}

export function importAesKey(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", concat(raw), "AES-GCM", extractable, ["encrypt", "decrypt"]);
}

/** An AES-256-GCM key from HKDF-SHA-256. */
export async function hkdfAesKey(ikm: Uint8Array, salt: string, info: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", concat(ikm), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8(salt), info: concat(info) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** base64(IV || ciphertext || tag) with a random 12-byte IV. */
export async function seal(key: CryptoKey, plaintext: Uint8Array, associated: Uint8Array): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: concat(associated) }, key, concat(plaintext));
  return toBase64(concat(iv, new Uint8Array(sealed)));
}

/** Opens what seal() made; throws when the key or the associated data differ. */
export async function open(key: CryptoKey, sealed: string, associated: Uint8Array): Promise<Bytes> {
  const data = fromBase64(sealed);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: data.slice(0, IV_BYTES), additionalData: concat(associated) },
    key,
    data.slice(IV_BYTES),
  );
  return new Uint8Array(plain);
}

/**
 * `record[key]` when it is the record's own property, else undefined. Records here are keyed by
 * ids a version, the server or a message names (computers, people, conversations, keys): looked up
 * plainly, an id such as `constructor`, `toString` or `__proto__` finds what every object has, and
 * two apps would read the same version differently (docs/E2EE.md, "Ids").
 */
export function own<T>(record: Readonly<Record<string, T>> | null | undefined, key: string | null | undefined): T | undefined {
  return record && typeof key === "string" && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Sets `record[key]` as the record's own property, whatever the id (assigned plainly, `__proto__` would replace its prototype). */
export function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
}

export { toBase64 };
