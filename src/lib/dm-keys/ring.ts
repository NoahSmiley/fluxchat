// An account's key ring and its backup (docs/E2EE.md, "Direct messages"). The ring holds every DM
// key the account has had (the current one and every earlier one), its computers, the keys it
// has seen for the people it talks to, and conversation keys others re-shared. The server keeps
// it sealed with a random backup key, which the recovery key and each computer's device key seal.
import {
  aad, concat, ecdh, exportPair, fromBase64, generateEcdhPair, hkdfAesKey, importAesKey, importRawPublic, importPublic,
  keyId, open, own, pairMatches, rawPublic, seal, setOwn, toBase64, utf8, type KeyPairJwk,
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
  /** Checks the backup versions it writes (versions.ts). Computers from before have none yet. */
  signingKey?: JsonWebKey;
  addedAt: string;
  /** This entry's keys, signed by its own signing key (deviceStatement). Computers from before have none. */
  proof?: string;
}

/** What a computer signs about itself: its id and keys, for this account. */
export function deviceStatement(userId: string, d: Pick<RingDevice, "id" | "publicKey" | "signingKey">): Uint8Array<ArrayBuffer> {
  const point = (k: JsonWebKey | undefined) => (k ? `${k.crv}:${k.x}:${k.y}` : "");
  return new TextEncoder().encode(JSON.stringify(["flux-dm-device-entry-v1", userId, d.id, point(d.publicKey), point(d.signingKey)]));
}

/** Whether two public keys are the same point. */
export function samePoint(a: JsonWebKey | undefined, b: JsonWebKey | undefined): boolean {
  return !!a && !!b && a.crv === b.crv && a.x === b.x && a.y === b.y;
}

/** How far in the future a sighting may be dated (clocks differ); one later than that is ignored. */
const MAX_AHEAD_MS = 5 * 60 * 1000;
export const fromTheFuture = (c: ContactKey) => !(Date.parse(c.seenAt) <= Date.now() + MAX_AHEAD_MS);

/** The key last accepted for someone. A change of a set-up account's key is worth a warning. */
export interface ContactKey {
  keyId: string;
  /** As the server hands it out (base64 JWK). */
  publicKey: string;
  /** It came from a key backup: it changes only when they reset or remove a computer. */
  setUp: boolean;
  seenAt: string;
  /**
   * Ids of every key seen for them: their history when first met (and while not set up), and
   * each current key since. Others in their history open nothing here.
   */
  seen?: string[];
  /** The person here compared safety codes for this key, and they matched. */
  verified?: boolean;
  /**
   * Their keys (as the server hands them out) that opened a message here or that this account
   * sealed to, newest last, at most MAX_OPENED: kept so their messages stay readable whatever the
   * server lists (a flood of uploads pushes older keys out of what it returns).
   */
  opened?: string[];
  /**
   * The computer of the account whose view of them this is, and its signature over the entry
   * (contactStatement): another computer takes an entry only from a computer of the account it
   * knows and that wasn't removed, so one a stolen computer wrote is dropped with its removal.
   */
  by?: string;
  sig?: string;
}

/**
 * What a computer signs for its entry for someone: the key, whether they set up, when it was seen,
 * and who signs. Which keys of theirs it saw or opened isn't covered: those are merged across
 * computers, and each counts only the keys it took itself.
 */
export function contactStatement(accountId: string, contactId: string, c: ContactKey): Uint8Array<ArrayBuffer> {
  return utf8(JSON.stringify(["flux-dm-contact-v1", accountId, contactId, c.keyId, c.publicKey, c.setUp, c.seenAt, c.by ?? null]));
}

/** Keys kept in a contact's `opened`. */
export const MAX_OPENED = 16;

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

const checked = new Map<string, Promise<boolean>>();

/** Whether a key's private half belongs to its public half (remembered: it takes two agreements). */
function soundKey(key: StoredKey): Promise<boolean> {
  const id = `${key.publicKey.x}.${key.publicKey.y}.${key.privateKey.d}.${key.privateKey.x}.${key.privateKey.y}`;
  let result = checked.get(id);
  if (!result) {
    if (checked.size > 4096) checked.clear();
    result = pairMatches(key);
    checked.set(id, result);
  }
  return result;
}

/**
 * Adds keys the ring doesn't have yet (by id), and puts a sound copy in place of one whose
 * private half isn't its public half's (a forged version could plant those). Keys that aren't
 * sound are never added. Keeps the ring's order and current key.
 */
export async function addKeys(ring: Ring, keys: StoredKey[]): Promise<Ring> {
  const out = [...ring.keys];
  const at = new Map<string, number>();
  for (let i = 0; i < out.length; i++) at.set(await storedKeyId(out[i]), i);
  let changed = false;
  for (const key of keys) {
    if (!(await soundKey(key))) continue;
    const id = await storedKeyId(key);
    const i = at.get(id);
    if (i === undefined) {
      at.set(id, out.length);
      out.push(key);
      changed = true;
    } else if (!(await soundKey(out[i]))) {
      out[i] = key;
      changed = true;
    }
  }
  return changed ? { ...ring, keys: out } : ring;
}

/** The ring with only its sound keys; null if its current key isn't one of them. */
export async function soundRing(ring: Ring): Promise<Ring | null> {
  const keys: StoredKey[] = [];
  let current = false;
  for (const key of ring.keys) {
    if (!(await soundKey(key))) continue;
    keys.push(key);
    if ((await storedKeyId(key)) === ring.current) current = true;
  }
  return current ? { ...ring, keys } : null;
}

/**
 * The later sighting of each contact wins; of two at the same moment, a set-up one (that is one
 * way). The keys of theirs that opened messages (`opened`) are kept from both: one computer's
 * newer sighting doesn't cost another the key an earlier message of theirs needs (each computer
 * still opens with only the keys it counts for them).
 */
export function mergeContacts(a: Record<string, ContactKey>, b: Record<string, ContactKey>): Record<string, ContactKey> {
  // A sighting dated in the future would win every merge for good: it is ignored.
  const out = Object.fromEntries(Object.entries(a).filter(([, c]) => !fromTheFuture(c)));
  for (const [userId, contact] of Object.entries(b)) {
    if (fromTheFuture(contact)) continue;
    const kept = own(out, userId);
    const newer = !kept || kept.seenAt < contact.seenAt || (kept.seenAt === contact.seenAt && !kept.setUp && contact.setUp);
    const [winner, other] = newer ? [contact, kept] : [kept, contact];
    const opened = [...new Set([...(other?.opened ?? []), ...(winner.opened ?? [])])].slice(-MAX_OPENED);
    setOwn(out, userId, opened.length ? { ...winner, opened } : winner);
  }
  return out;
}

/** A time for a new sighting of someone: now, or just after `known`'s, so it always replaces it. */
export function after(known: ContactKey | undefined): string {
  const now = nowIso();
  return known && known.seenAt >= now ? new Date(Date.parse(known.seenAt) + 1).toISOString() : now;
}

/** Conversation keys kept per DM: a contact's shares can't grow a ring past what the server takes. */
export const MAX_CONVERSATION_KEYS = 512;

/** base64 of exactly 32 bytes: an AES-256 key. */
export function isConversationKey(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(key);
}

export function mergeConversationKeys(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, string[]> {
  const out = { ...a };
  for (const [dm, keys] of Object.entries(b)) {
    setOwn(out, dm, [...new Set([...(own(out, dm) ?? []), ...keys])].filter(isConversationKey).slice(0, MAX_CONVERSATION_KEYS));
  }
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isJwk = (v: unknown) => isObject(v) && typeof v.x === "string" && typeof v.y === "string";
const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === "string");

/** Whether `ring` has a ring's shape, so nothing built on it trips over a missing or odd field. */
function wellFormed(ring: unknown): ring is Ring {
  if (!isObject(ring) || typeof ring.current !== "string" || !strings(ring.removedDevices)) return false;
  const keys = Array.isArray(ring.keys)
    && ring.keys.every((k) => isObject(k) && isJwk(k.publicKey) && isJwk(k.privateKey) && typeof (k.privateKey as JsonWebKey).d === "string");
  const devices = Array.isArray(ring.devices) && ring.devices.every((d) => isObject(d) && typeof d.id === "string" && typeof d.name === "string"
    && typeof d.platform === "string" && isJwk(d.publicKey) && (d.signingKey === undefined || isJwk(d.signingKey))
    && (d.proof === undefined || typeof d.proof === "string"));
  const contacts = isObject(ring.contacts) && Object.values(ring.contacts).every((c) => isObject(c) && typeof c.keyId === "string"
    && typeof c.publicKey === "string" && typeof c.setUp === "boolean" && typeof c.seenAt === "string" && (c.seen === undefined || strings(c.seen))
    && (c.opened === undefined || (strings(c.opened) && (c.opened as string[]).length <= MAX_OPENED)));
  const conversationKeys = isObject(ring.conversationKeys) && Object.values(ring.conversationKeys).every(strings);
  return keys && devices && contacts && conversationKeys;
}

/** Opens a backup's ring; throws if the backup key, account, version or current key differ, or it isn't a ring. */
export async function openRing(data: string, backupKey: Uint8Array, userId: string, version: number, currentKeyId: string): Promise<Ring> {
  const plain = await open(await importAesKey(backupKey), data, aad(BACKUP, userId, version, currentKeyId));
  const ring: unknown = JSON.parse(new TextDecoder().decode(plain));
  if (!wellFormed(ring) || ring.v !== 1 || ring.userId !== userId || ring.current !== currentKeyId) throw new Error("backup does not match its account");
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

export async function openForDevice(sealed: string, devicePrivate: CryptoKey, userId: string, deviceId: string, version: number): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = fromBase64(sealed);
  const temporary = await importRawPublic(bytes.slice(0, 65));
  const shared = await ecdh(devicePrivate, temporary);
  return open(await deviceCipher(shared, userId, deviceId), toBase64(bytes.slice(65)), aad(DEVICE, userId, deviceId, version));
}
