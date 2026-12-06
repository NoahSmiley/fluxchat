// An account's key ring and its backup (docs/E2EE.md, "Direct messages"). The ring holds every DM
// key the account has had (the current one and every earlier one), its computers, the keys it
// has seen for the people it talks to, and conversation keys others re-shared. The server keeps
// it sealed with a random backup key, which the recovery key and each computer's device key seal.
import {
  aad, concat, ecdh, exportPair, fromBase64, generateEcdhPair, hkdfAesKey, importAesKey, importPrivate,
  importRawPublic, importPublic, keyId, open, rawPublic, seal, toBase64, utf8, type KeyPairJwk,
} from "./primitives.js";

export interface StoredKey extends KeyPairJwk {
  addedAt: string;
}

/** One of the account's computers. Its device key receives the backup key when that changes. */
export interface RingDevice {
  id: string;
  name: string;
  platform: string;
  /** The computer's call identity fingerprint (docs/E2EE.md, "Identity"), when known. */
  fingerprint: string | null;
  publicKey: JsonWebKey;
  addedAt: string;
}

/** The key last accepted for someone. A change of a set-up account's key is worth a warning. */
export interface ContactKey {
  keyId: string;
  /** As the server hands it out (base64 JWK). */
  publicKey: string;
  /** It came from a key backup: it changes only when they reset or remove a computer. */
  setUp: boolean;
  seenAt: string;
}

export interface Ring {
  v: 1;
  userId: string;
  /** The id of the key this account sends with. */
  current: string;
  keys: StoredKey[];
  devices: RingDevice[];
  /** Removed computers: a merge never brings them back. */
  removedDevices: string[];
  contacts: Record<string, ContactKey>;
  /** Raw conversation keys (base64) the other person re-shared, by DM channel id. */
  conversationKeys: Record<string, string[]>;
}

export const nowIso = () => new Date().toISOString();

export async function newStoredKey(): Promise<StoredKey> {
  return { ...(await exportPair(await generateEcdhPair())), addedAt: nowIso() };
}

export const storedKeyId = (key: StoredKey) => keyId(key.publicKey);

export function emptyRing(userId: string, current: StoredKey, currentId: string): Ring {
  return { v: 1, userId, current: currentId, keys: [current], devices: [], removedDevices: [], contacts: {}, conversationKeys: {} };
}

/** Adds keys the ring doesn't have yet (by id); keeps its order and current key. */
export async function addKeys(ring: Ring, keys: StoredKey[]): Promise<Ring> {
  const have = new Set(await Promise.all(ring.keys.map(storedKeyId)));
  const added: StoredKey[] = [];
  for (const key of keys) {
    const id = await storedKeyId(key);
    if (!have.has(id)) {
      have.add(id);
      added.push(key);
    }
  }
  return added.length ? { ...ring, keys: [...ring.keys, ...added] } : ring;
}

/** The later sighting of each contact wins. */
export function mergeContacts(a: Record<string, ContactKey>, b: Record<string, ContactKey>): Record<string, ContactKey> {
  const out = { ...a };
  for (const [userId, contact] of Object.entries(b)) {
    if (!out[userId] || out[userId].seenAt < contact.seenAt) out[userId] = contact;
  }
  return out;
}

export function mergeConversationKeys(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, string[]> {
  const out = { ...a };
  for (const [dm, keys] of Object.entries(b)) out[dm] = [...new Set([...(out[dm] ?? []), ...keys])];
  return out;
}

/**
 * `extra` merged into `base`: every key, contact and re-shared key of both. `base` (the
 * newest backup) keeps its current key and its computers, minus any either side removed.
 */
export async function mergeRings(base: Ring, extra: Pick<Ring, "keys" | "contacts" | "conversationKeys"> & Partial<Pick<Ring, "removedDevices">>): Promise<Ring> {
  const removed = [...new Set([...base.removedDevices, ...(extra.removedDevices ?? [])])];
  const withKeys = await addKeys(base, extra.keys);
  return {
    ...withKeys,
    devices: base.devices.filter((d) => !removed.includes(d.id)),
    removedDevices: removed,
    contacts: mergeContacts(base.contacts, extra.contacts),
    conversationKeys: mergeConversationKeys(base.conversationKeys, extra.conversationKeys),
  };
}

const BACKUP = "flux-dm-backup-v1";
const DEVICE = "flux-dm-device-v1";

/** The ring sealed with the backup key, bound to its account, version and current key. */
export async function sealRing(ring: Ring, backupKey: Uint8Array, version: number): Promise<string> {
  return seal(await importAesKey(backupKey), utf8(JSON.stringify(ring)), aad(BACKUP, ring.userId, version, ring.current));
}

/** Opens a backup's ring; throws if the backup key, account, version or current key differ. */
export async function openRing(data: string, backupKey: Uint8Array, userId: string, version: number, currentKeyId: string): Promise<Ring> {
  const plain = await open(await importAesKey(backupKey), data, aad(BACKUP, userId, version, currentKeyId));
  const ring = JSON.parse(new TextDecoder().decode(plain)) as Ring;
  if (ring.v !== 1 || ring.userId !== userId || ring.current !== currentKeyId) throw new Error("backup does not match its account");
  return ring;
}

async function deviceCipher(shared: Uint8Array, userId: string, deviceId: string) {
  return hkdfAesKey(shared, DEVICE, concat(utf8(userId), new Uint8Array(1), utf8(deviceId)));
}

/**
 * The backup key sealed for one computer's device key, with a fresh temporary key:
 * base64(temporary public point (65 bytes) || IV || AES-GCM(HKDF(ECDH), backup key)).
 */
export async function sealForDevice(backupKey: Uint8Array, device: Pick<RingDevice, "id" | "publicKey">, userId: string, version: number): Promise<string> {
  const temporary = await generateEcdhPair();
  const shared = await ecdh(temporary.privateKey, await importPublic(device.publicKey));
  const sealed = fromBase64(await seal(await deviceCipher(shared, userId, device.id), backupKey, aad(DEVICE, userId, device.id, version)));
  return toBase64(concat(await rawPublic(temporary.publicKey), sealed));
}

export async function openForDevice(sealed: string, devicePrivate: JsonWebKey, userId: string, deviceId: string, version: number): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = fromBase64(sealed);
  const temporary = await importRawPublic(bytes.slice(0, 65));
  const shared = await ecdh(await importPrivate(devicePrivate), temporary);
  return open(await deviceCipher(shared, userId, deviceId), toBase64(bytes.slice(65)), aad(DEVICE, userId, deviceId, version));
}
