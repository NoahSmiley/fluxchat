// One signed-in account's DM keys on this computer (docs/E2EE.md, "Direct messages").
//
// Modes:
// - legacy: the server predates key backups (404 on them). A computer that never held the ring
//   is exactly 0.6: one key per install, uploaded on every start. One that holds it keeps its
//   keys and the keys it accepted for people, and uploads the account's key as 0.6 would.
// - unset: the account has no key backup yet. This computer's own key (its 0.6 identity, or a
//   new one) is uploaded on start as before; reading tries every key.
// - ready: the account has a backup and this computer holds a ring it trusts.
// - locked: the account has a backup this computer can't open (a new computer, cleared data,
//   a removed computer). It reads what its own keys open and can't send until the person signs
//   in with the account's password here, which opens the account's vault (docs/E2EE.md).
//
// A computer trusts a backup version it opens with the backup key it holds (only holders could
// have sealed it), or one signed by a computer of the account it already trusts and hasn't seen
// removed, which may hand it a new backup key. It walks every version since the last it trusted,
// and judges each by the computers it has taken in, with the keys it first saw for them. A newer
// version it can't trust changes nothing here: it keeps its keys, says so, and writes over it
// (versions.ts, "Trusting a version" in the docs). A computer enters the ring here only from a
// version it wrote itself; one version leaves this computer out only by changing the account key.
import { encrypt as sealMessage, encryptV2, messageHeader, newMessageId } from "@/lib/crypto.js";
import type { DMMessage } from "@/types/shared.js";
import type { DeviceClaim, DeviceSeen, KeyBackup, KeyBackupWrite, KeyChange, KeyShare, PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { Conversation, type MyKey, type TheirKey } from "./candidates.js";
import { safetyCode } from "./codes.js";
import { observe as observeContact, trustedIds } from "./contacts.js";
import {
  claimLegacyIdentity, loadAccount, newDevice, readLegacyIdentity, saveAccount, writeLegacyIdentity, type JoinedDevice, type JoinedWhile,
  type KnownDevice, type LocalAccount,
} from "./local.js";
import {
  aad, fromBase64, importAesKey, importPrivate, importPublic, keyId, open, own, parseWireKey, randomBytes, rawPublic, seal, setOwn, sign,
  toBase64, toWireKey, utf8, verify,
} from "./primitives.js";
import { isVaultSeal, openBackupKey, sealBackupKey } from "./vault-key.js";
import { newVaultKey } from "@/lib/password/vault.js";
import {
  addKeys, after, contactStatement, emptyRing, isConversationKey, MAX_CONVERSATION_KEYS, MAX_OPENED, mergeContacts, mergeConversationKeys, mergeRings,
  newStoredKey, nowIso, deviceStatement, fromTheFuture, openForDevice, openRing, samePoint, sealForDevice, sealRing, soundRing, storedKeyId, type ContactKey, type Ring, type RingDevice,
  type StoredKey,
} from "./ring.js";
import { MAX_SHARE_LEN, MAX_SHARES, sharedKeys } from "./shares.js";
import { signVersion, verifyVersion, writeFields } from "./versions.js";

export type DMKeyMode = "starting" | "legacy" | "unset" | "ready" | "locked";

/** The server's DM key routes (src/lib/api/dmKeys.ts); tests pass a fake. */
export interface DMKeysApi {
  setPublicKey(publicKey: string): Promise<void>;
  getPublicKey(userId: string): Promise<{ publicKey: string | null }>;
  getPublicKeys(userId: string): Promise<PublicKeyHistory>;
  getKeyBackup(version?: number): Promise<{ backup: KeyBackup | null }>;
  listKeyBackups(): Promise<{ versions: { version: number; sealedKey: string; createdAt: string }[] }>;
  /** `grant`: a fresh Athion approval, which a version that changes the account's key needs. */
  putKeyBackup(write: KeyBackupWrite, grant?: string): Promise<{ version: number; createdAt?: string }>;
  touchDevice(deviceId: string, claim?: DeviceClaim): Promise<void>;
  listDevices(): Promise<DeviceSeen[]>;
  /** SHA-256 of this session's token, base64. */
  sessionHash(): Promise<string>;
  shareKeys(dmChannelId: string, data: string): Promise<void>;
  getKeyShares(dmChannelId: string): Promise<{ items: KeyShare[] }>;
}

export interface DeviceInfo {
  name: string;
  platform: string;
  fingerprint: string | null;
}

/**
 * Something about a person's keys for the person here to see. `changed`: a set-up contact's key
 * isn't the one accepted here (`contact` is the new one); messages to them go to the accepted key
 * until the new one is accepted. `unknown-key`: a message from them opened only with a key never
 * seen for them (`contact` is that key); it isn't shown.
 */
export interface KeyNotice {
  userId: string;
  kind: "changed" | "unknown-key";
  contact: ContactKey;
  /** Their key changed and then changed back to the one accepted here: `contact` is that one. */
  back?: boolean;
  /**
   * For `changed`: their keys this computer sees them move on from if it is accepted (each shown
   * here as theirs while the change waited, and those their history listed before `contact`).
   */
  before?: string[];
}

/**
 * `stale`: the vault key opens the server's latest version, but that is off the line of versions
 * this computer trusts (older by number, or another line under its number: a server gone back), or
 * is sealed with a vault this computer saw the account move on from. The key may be one the account
 * replaced on a line the server hides from this computer, so nothing is sealed with it: this
 * computer joins only by a rotation (rejoin), approved with the password.
 */
export type UnlockResult = { ok: true } | { ok: false; reason: "format" | "mismatch" | "older" | "stale"; replacedAt?: string };

/** What unlocking for a rejoin answers: as unlock(), and whether it joined by the rotation. */
type Unlocked = UnlockResult | { ok: true; rotated: true };

export type AccountDevice = RingDevice & { lastSeen: string | null; current: boolean };

export const KEY_UNAVAILABLE = "[encrypted message - key unavailable]";
export const DECRYPTION_FAILED = "[encrypted message - decryption failed]";
/** In place of a message no key opens that the server says an old app (0.6) sent after its account set up. */
export const FROM_OLD_APP = "[sent from an old version of Flux, so it can't be read]";
/** In place of a message the server delivers under another id than the one its encryption names. */
export const COPIED = "[a copy of another message, so it isn't shown]";
/** In place of a message sealed with a key of this account's dated after that key was replaced. */
export const AFTER_REPLACED = "[sealed with a key that was replaced before it was sent, so it isn't shown]";
/**
 * What a set-up sender puts before the text of a v1 message, under the encryption: v2's set-up
 * flag, for someone the server says isn't set up (docs/E2EE.md, "Messages"). Invisible characters
 * (INVISIBLE SEPARATOR, WORD JOINER), so a 0.6 app shows the text as it was written, then the
 * sender's tag (setUpMark): a 0.6 contact who pastes a message of theirs carries their tag, not his.
 */
export const SET_UP_MARK = "\u2063\u2060\u2063\u2060";
/** The invisible characters a sender's tag is written in, two bits each. */
const TAG_SYMBOLS = ["\u2060", "\u2061", "\u2062", "\u2063"];
const TAG_LENGTH = 12;

/** The mark a set-up `senderId` puts before a v1 message's text: SET_UP_MARK, then 24 bits of a hash of who sends. */
export async function setUpMark(senderId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(JSON.stringify(["flux-dm-setup-mark-v1", senderId]))));
  let tag = "";
  for (let i = 0; i < TAG_LENGTH; i++) tag += TAG_SYMBOLS[(digest[i >> 2] >> ((i & 3) * 2)) & 3];
  return SET_UP_MARK + tag;
}

/**
 * A v1 message's text without a set-up mark at its start (whoever's it is: a 0.6 contact may paste
 * one), and whether it is its sender's own.
 */
async function readMark(text: string, senderId: string): Promise<{ text: string; marked: boolean }> {
  if (!text.startsWith(SET_UP_MARK)) return { text, marked: false };
  const tag = text.slice(SET_UP_MARK.length, SET_UP_MARK.length + TAG_LENGTH);
  if (tag.length !== TAG_LENGTH || [...tag].some((c) => !TAG_SYMBOLS.includes(c))) return { text: text.slice(SET_UP_MARK.length), marked: false };
  const theirs = await setUpMark(senderId);
  return { text: text.slice(SET_UP_MARK.length + TAG_LENGTH), marked: text.startsWith(theirs) };
}
const RESHARE = "flux-dm-reshare-v1";
const WRITE_ATTEMPTS = 5;
/** How soon a message no key opens may fetch the sender's keys again. */
const REFETCH_AFTER_MS = 10_000;
/** Keys of someone's history tried on a message: the most recently seen (the server keeps 256). */
const MAX_THEIR_KEYS = 64;
/** Ids of someone's keys counted for them here (local.contactKeys), the newest. */
const MAX_COUNTED = 256;
/** Ids of someone's keys this computer saw them move on from (local.movedOn), the newest. */
const MAX_MOVED_ON = 128;

/** The account was set up elsewhere while this computer was setting it up. */
class AlreadySetUp extends Error {
  constructor() {
    super("Your account was just set up on another computer");
  }
}

/** This computer can't send until it is unlocked. */
export class DMKeysLocked extends Error {
  constructor() {
    super("Unlock this computer to send messages");
  }
}

/**
 * The server wants a fresh Athion approval for this key change (starting over, removing a
 * computer): there was none, or it ran out (they last five minutes) or was used.
 */
export class ApprovalNeeded extends Error {
  constructor() {
    super("Changing your encryption key needs you to approve it in Athion first");
  }
}

/**
 * A set-up contact's key changed and the person here hasn't accepted the new one: nothing is
 * sealed for them until then, neither to the new key, which only the server vouches for, nor to
 * the old one, which a computer they removed may still hold.
 */
export class SendHeld extends Error {
  constructor() {
    super("Their encryption key changed. Compare codes or accept the new key before sending.");
  }
}

/**
 * The account's current key, as the server's latest version has it, isn't this computer's: the
 * account moved on in a way this computer couldn't follow (starting over elsewhere). It sends
 * nothing under the old key until the recovery key brings it up to date.
 */
export class KeyOutOfDate extends Error {
  constructor() {
    super("Your account has a newer encryption key than this computer. Enter your recovery key to send from it again.");
  }
}

/**
 * The server's latest version doesn't seal this computer (its joining lost by a restore, say): the
 * server drops what it sends then, so it sends nothing until it is sealed again.
 */
export class NotSealed extends Error {
  constructor(serverBehind: boolean) {
    super(serverBehind
      ? "Your Flux server's copy of your keys doesn't have this computer in it, as after it's restored from a backup: nothing sent from here would arrive. Put your keys back on it first."
      : "Your key backup on the server doesn't have this computer in it yet: nothing sent from here would arrive. Enter your recovery key to add it.");
  }
}

/**
 * The server answers as if it predated key backups, to a computer that holds the account's ring:
 * it won't send someone set up the 0.6 format, which can be passed off as theirs or shown twice.
 */
export class ServerTooOld extends Error {
  constructor() {
    super("Your Flux server answers like an older version, so this can't be sent securely. Try again later.");
  }
}

/**
 * The server's latest key backup version is older than the one this computer trusts (its database
 * restored from a backup, say): nothing is written over it until this computer's version is put back.
 */
export class ServerBehind extends Error {
  constructor() {
    super("Your Flux server has an older copy of your keys than this computer. Put yours back on it first.");
  }
}

/**
 * The server's copy of the account names a key this computer never held (the account moved on in
 * a way it can't check: another computer put a newer version back), or was sealed since with a
 * backup key it doesn't hold: it puts nothing back, and its recovery key brings it in.
 */
export class CantPutBack extends Error {
  constructor() {
    super("Your Flux server has a copy of your keys this computer can't put its own over. Enter your recovery key here instead.");
  }
}

/**
 * A computer this one removed is in the server's key backup again, or holds the account key this
 * computer has (a version sealed for it after a restore lost its removal): it is removed again
 * first. Nothing is written but that removal, nor sent with that key.
 */
export class RemovalLost extends Error {
  constructor() {
    super("A computer you removed is back in your key backup, as when your Flux server is restored from a backup. Remove it again first.");
  }
}

/**
 * Notes to yourself are sealed with the account's key (docs/E2EE.md, "Notes to yourself"): a
 * computer without the account's keys (not set up yet) writes none, since no other computer of the
 * account could read it.
 */
export class NotesNeedKeys extends Error {
  constructor() {
    super("Notes to yourself are sealed with your account's key, which isn't set up yet. Enter your password first.");
  }
}

/**
 * The vault key opens a line this computer can't vouch for (UnlockResult `stale`): it joins only by
 * a rotation, approved with the password (rejoin).
 */
export class RejoinNeeded extends Error {
  constructor() {
    super("Your account's backup is on a line this computer can't vouch for: it joins with a new key.");
  }
}

/** Another computer wrote a version while a rejoin wrote its own (409): rejoin tries again. */
class RejoinRaced extends Error {
  constructor() {
    super("Your key backup changed meanwhile. Try again.");
  }
}

/** Newer backup versions this computer can't check: it won't write over them. */
class BackupUntrusted extends Error {
  constructor() {
    super("Your key backup has changes this computer can't check. Unlock it with your recovery key.");
  }
}

/** The version a move off a recovery key would build on is sealed with a vault already: nothing is written. */
class NotMoving extends Error {}

interface Mine extends MyKey {
  stored: StoredKey;
  publicKey: CryptoKey;
}

type TheirCurrent = TheirKey & { wire: string };

interface Theirs {
  current: TheirCurrent | null;
  setUp: boolean;
  keys: TheirCurrent[];
  fetchedAt: number;
}

interface Written {
  ring: Ring;
  backupKey: Uint8Array<ArrayBuffer>;
  sealedKey: string;
}

/** A backup version this computer trusts: its ring, the backup key that opens it, and its sealed key. */
interface Trusted extends Written {
  version: number;
  /** The version's sealed data as the server holds it, when known: tells this version from another under its number. */
  data?: string;
  /** When the server took it, when known: a version dated before it doesn't follow it (catchUp). */
  createdAt?: string;
}

/** A removal on a server gone back (removeDevice): the computer, and the new keys it is removed under. */
interface Removal {
  deviceId: string;
  account: StoredKey;
  backupKey: Uint8Array<ArrayBuffer>;
  sealedKey: string;
}

/** `ring` under `account` as its current key, without computer `deviceId`, which stays removed. */
async function withoutDevice(ring: Ring, account: StoredKey, deviceId: string): Promise<Ring> {
  const keyed = await addKeys(ring, [account]);
  return {
    ...keyed,
    current: await storedKeyId(account),
    devices: keyed.devices.filter((d) => d.id !== deviceId),
    removedDevices: [...new Set([...keyed.removedDevices, deviceId])],
  };
}

/** SHA-256 of a version's data, base64: what a computer keeps to know its version again. */
async function dataHash(data: string): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(data))));
}

/**
 * Where the versions after a trusted one leave this computer. `current`: the latest is trusted.
 * `untrusted`: newer versions, none of which it can trust; it may write over them. `gap`: newer
 * versions it can't check, some of those between being gone; it won't write over them.
 * `excluded`: a computer of the account it trusts wrote one without it (it was removed, or the
 * account started over), or, for a computer joining, replaced the version it joined from.
 */
interface CaughtUp extends Walk {
  latest: KeyBackup;
  trusted: Trusted;
  state: "current" | "untrusted" | "gap" | "excluded";
  /** When the first version after `trusted` that it doesn't trust was written. */
  replacedAt?: string;
}

/** What walking the versions learned about the account's computers, kept once the walk is taken. */
interface Walk {
  /** Every computer taken in, with the keys first seen for it (this computer's own included). */
  known: Record<string, KnownDevice>;
  /** Computers taken in on this walk. */
  joined: RingDevice[];
  /** The walk of a computer joining, from the version it opened: what it finds isn't news to announce. */
  firstLook: boolean;
  /** Every computer removed from the account, as this computer has seen them: it only grows. */
  removed: Set<string>;
  /**
   * The account's keys replaced on this walk, with the time of the version that replaced each. With
   * no prototype: a key id is only ever its own entry.
   */
  replaced: Record<string, string>;
  /**
   * A version gave a computer taken in other keys, listed a computer that never wrote itself in,
   * or, written by a computer of the account, left this one out without changing the account key.
   */
  tampered: boolean;
}

type Verdict =
  | { kind: "open"; ring: Ring; backupKey: Uint8Array<ArrayBuffer> }
  | { kind: "excluded" }
  /** `leftOut`: signed by a computer it trusts, with nothing sealed for this one and the same account key. */
  | { kind: "untrusted"; leftOut?: boolean };

/**
 * Whether a version's ring lists every computer the version seals the backup key for, as every
 * version a computer of the account writes does. One that doesn't was tampered with: a computer
 * joining from it would leave the others out of what it writes.
 */
const listsItsSeals = (ring: Ring, backup: KeyBackup) => Object.keys(backup.deviceKeys).every((id) => ring.devices.some((d) => d.id === id));

/** Backup keys a computer keeps from before its current one (local.ts previousBackupKeys). */
const KEPT_BACKUP_KEYS = 8;
/** Seals of versions a computer moved on from that it keeps (local.ts retiredSeals). */
const RETIRED_SEALS = 16;

/** A public key's id, as the server hands it out; null if it isn't one. */
async function wireKeyId(wire: string): Promise<string | null> {
  const jwk = parseWireKey(wire);
  return jwk ? keyId(jwk).catch(() => null) : null;
}

/** Ids of keys as the server hands them out, worked out once each (namesItsKey runs on every ring taken). */
const wireIds = new Map<string, Promise<string | null>>();

/**
 * Whether an entry for someone names its own key: its `keyId` is the id of its `publicKey`, made as
 * every key id is (primitives.ts keyId). Every entry an app makes does. One that doesn't was
 * tampered with: a stolen computer, before its removal, writing a key of its own under the id of
 * the key accepted for them, which would be sealed to, re-shared to, and kept as theirs. It is never
 * taken, kept, signed or used (docs/E2EE.md, "Key changes and the safety code").
 */
async function namesItsKey(c: ContactKey): Promise<boolean> {
  let id = wireIds.get(c.publicKey);
  if (!id) {
    if (wireIds.size > 4096) wireIds.clear();
    id = wireKeyId(c.publicKey);
    wireIds.set(c.publicKey, id);
  }
  return (await id) === c.keyId;
}

/** `contacts` without the entries that don't name their own key, and whether there were any. */
async function withoutPlanted(contacts: Record<string, ContactKey>): Promise<[Record<string, ContactKey>, boolean]> {
  const kept: [string, ContactKey][] = [];
  for (const [id, c] of Object.entries(contacts)) if (await namesItsKey(c)) kept.push([id, c]);
  return kept.length === Object.keys(contacts).length ? [contacts, false] : [Object.fromEntries(kept), true];
}

const statusOf = (e: unknown) => (typeof e === "object" && e !== null ? (e as { status?: number }).status : undefined);
const wantsApproval = (e: unknown) =>
  statusOf(e) === 403 && (e as { body?: { reauth?: unknown } }).body?.reauth === true;
const sameRing = (a: Ring, b: Ring) => JSON.stringify(a) === JSON.stringify(b);

export class DMKeyAccount {
  mode: DMKeyMode = "starting";
  local: LocalAccount | null = null;
  /** The ring in use: the newest trusted version's, with what this computer hasn't written into one yet. */
  ring: Ring | null = null;
  readonly notices = new Map<string, KeyNotice>();
  /**
   * A newer backup version this computer couldn't trust: it kept its keys. It stays until the
   * person dismisses it, even once this computer has written over that version.
   */
  alert: "untrusted-backup" | "tampered" | "server-behind" | "removal-lost" | null = null;
  /**
   * A computer this one removed that the server's latest version seals again (the removal was
   * lost: its database restored from before it, then written to): it is removed again, with an
   * approval, before anything else is written ("removal-lost").
   */
  lostRemoval: { id: string; name: string } | null = null;
  /**
   * The server's latest version is older than the one this computer trusts: it sends with its own
   * (newer) key all the same, writes nothing, and offers to put its version back (restoreServer).
   */
  serverBehind = false;
  /** Computers that joined the account since this one last looked: announced until dismissed (kept across restarts). */
  joined: JoinedDevice[] = [];
  /** After a removal from here: the computers that joined while the removed one was in, until dismissed. */
  joinedWhile: JoinedWhile | null = null;
  private mine: Mine[] = [];
  private sendKey: Mine | null = null;
  /** The id of the account's current key in the server's latest version, once set up. */
  private serverCurrent: string | null = null;
  /** This computer's claim on its session, made on each start; writes wait for it (the server wants it). */
  private claimed: Promise<void> = Promise.resolve();
  /** Its last claim was refused as one new computer too many today (429): claimedNow makes it again. */
  private claimRefused = false;
  /** The new account key the next start over or removal uses, made before its approval names it. */
  private pendingKey: StoredKey | null = null;
  /**
   * The new vault key the next start over or removal seals the new backup key with (made with
   * pendingKey): a key change never keeps the vault key, which a password that got out, or a
   * session that once had the vault, would go on opening.
   */
  private pendingVault: string | null = null;
  private readonly theirs = new Map<string, Promise<Theirs>>();
  /** People whose keys were fetched before this computer's latest start: fetched again before sending. */
  private readonly stale = new Set<string>();
  /** A computer joining is taking its first look at the account (checkRing: the account's entries win). */
  private firstLook = false;
  /** Whether the server's latest version seals this computer (or there is none): else it sends nothing. */
  private sealedHere = true;
  /** When the server took the version this computer last wrote, by the server's clock (put). */
  private writtenAt: string | null = null;
  /** Key shares already tried, per conversation, and the passes over them running or queued. */
  private readonly sharesDone = new Map<string, Set<string>>();
  private readonly sharesRunning = new Map<string, Promise<boolean>>();
  private readonly sharesNext = new Map<string, Promise<boolean>>();
  private readonly refetching = new Map<string, Promise<Theirs>>();
  private readonly conversations = new Map<string, { userId: string; conv: Promise<Conversation> }>();
  /** The key each person's safety code was last shown for: what accepting their key means. */
  private readonly shown = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly userId: string,
    private readonly api: DMKeysApi,
    private readonly idb: IDBFactory,
    private readonly device: () => Promise<DeviceInfo>,
    /** Something the UI shows changed. */
    private readonly changed: () => void = () => {},
  ) {}

  /** Operations that read and write the account's state run one at a time. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private get state(): LocalAccount {
    if (!this.local) throw new Error("DM keys not started");
    return this.local;
  }

  private async save() {
    if (this.local) await saveAccount(this.idb, this.local);
  }

  // ---- Starting ----

  /** On every gateway connection: works out the mode from the server and this computer. */
  start(): Promise<void> {
    return this.serial(() => this.startNow());
  }

  private async startNow(): Promise<void> {
    // Each (re)connect starts here: events missed while offline (someone's key changed) aren't
    // replayed, so people's keys are fetched again before anything is sent to them. Reading keeps
    // the keys it has meanwhile (a computer signed out by its removal still reads what it could).
    for (const id of this.theirs.keys()) this.stale.add(id);
    const previous = this.local;
    const local = (this.local = await loadAccount(this.idb, this.userId));
    // What was learned about people while the record was read isn't lost: it goes on with it.
    if (previous) {
      local.contacts = mergeContacts(local.contacts, previous.contacts);
      local.conversationKeys = mergeConversationKeys(local.conversationKeys, previous.conversationKeys);
    }
    // What the person hasn't dismissed yet stays, across restarts.
    this.joined = local.announced ?? this.joined;
    this.joinedWhile = local.joinedWhile ?? this.joinedWhile;
    if (local.alert && this.alert !== "server-behind") this.alert = local.alert;
    // Says which computer this session is first: only then does the server take its writes.
    this.touch();
    let latest: KeyBackup | null;
    try {
      latest = (await this.api.getKeyBackup()).backup;
    } catch (e) {
      if (statusOf(e) === 404) return this.startOnOldServer();
      // No answer: carry on with what this computer has until the next connection.
      return this.carryOn();
    }
    // A computer that holds the ring never takes "no backup" for an answer: the server lost it
    // (restored from before the account set up), or lies. One that trusts a version says the
    // server is behind, and offers to put that version back (as the first, with a setup approval).
    this.serverCurrent = latest ? await wireKeyId(latest.publicKey) : null;
    this.sealedHere = !latest || !!own(latest.deviceKeys, local.deviceId);
    if (!latest && local.ring && local.backupKey) {
      this.serverBehind = true;
      this.alert = "server-behind";
      this.changed();
      return this.carryOn();
    }
    if (!latest) return local.ring ? this.carryOn() : this.startUnset();
    // This computer's 0.6 key goes into the account's ring: messages it sent or received were sealed with it.
    await this.claimInstallKey(false);
    const from = await this.trustedVersion();
    if (!from) return this.lock();
    // Off this computer's line of versions (older by number than the one it trusts, or the same
    // number with other contents): not taken (it could undo a removal). If its key is one this
    // computer holds, the server has gone back (a database restored from before): this computer
    // says so and offers to put its version back. A key it never held means the account moved on
    // in a way it can't check (another computer put a newer version back): it keeps its keys,
    // sends nothing (the server's key isn't its own), and asks for the recovery key.
    const diverged = await this.diverged(latest, from);
    this.serverBehind = diverged && (await this.goneBack(from.ring, this.serverCurrent));
    // A computer is in the account once a version lists it: one whose joining never reached the
    // server (its write lost) asks for the recovery key again, as a new computer does. One refused
    // because the version seals a computer it removed goes on: it removes that one again.
    const listed = (ring: Ring) => ring.devices.some((d) => d.id === local.deviceId) || !!this.exposure(ring.current);
    if (!listed(from.ring)) return this.lock();
    if (diverged) {
      // Its own account key is one a computer it removed holds: not put back. Removing that
      // computer again puts this computer's version back without it, under new keys.
      const exposed = this.serverBehind ? this.exposure(from.ring.current) : null;
      if (exposed) {
        this.lostRemoval = exposed;
        this.alert = "removal-lost";
      } else if (this.serverBehind) this.alert = "server-behind";
      else this.raise("untrusted-backup");
      this.changed();
      return this.useRing(this.withPending(from.ring), "ready");
    }
    if (this.alert === "server-behind") this.alert = null;
    const start = await this.walkFrom(latest, from);
    const caught = await this.catchUp(latest, start, true);
    if (caught.state === "excluded") {
      this.keysReplaced(caught.replaced);
      await this.save().catch(() => {});
      return this.lock();
    }
    this.noteWalk(caught);
    const trusted = caught.trusted.version > start.version ? await this.adoptVersion(caught.trusted) : caught.trusted;
    if (!listed(trusted.ring)) return this.lock();
    if (caught.state !== "current") this.raise("untrusted-backup");
    // The changes it couldn't check are gone from the server (it is honest again, and nothing was
    // written over them since): "couldn't check" no longer holds. Written over, they stay told, as
    // a tamper alert does, until the person dismisses it.
    else if (this.alert === "untrusted-backup" && latest.version <= (local.untrustedSince ?? -1)) this.dismissAlert();
    if (caught.state === "current") await this.noteLostRemoval(latest, trusted);
    await this.useRing(this.withPending(trusted.ring), "ready");
    // Bring in what only this computer has (its own keys, people's keys, itself), and write over
    // a version it can't trust, so the recovery key and the other computers keep working.
    try {
      await this.write(async (base) => ({ ...base, ring: await this.withThisDevice(await this.mergeLocal(base.ring)) }), { skipIfSame: true });
    } catch {
      // Kept as it is here; the next start tries again.
    }
    this.touch();
  }

  /**
   * Whether the server's latest version is off this computer's line of versions: older by number
   * than the one it trusts, or one with its number (the latest, or an earlier one) holding other
   * contents (a database restored, then written to again). Version numbers alone can't tell.
   */
  private async diverged(latest: KeyBackup, from: Trusted): Promise<boolean> {
    // An account key this computer saw replaced (a removal, starting over) named again: the server
    // went back to before that, whatever its numbers say (it may have been written past this
    // computer's number since, the versions between pruned).
    const serverKey = await wireKeyId(latest.publicKey);
    if (serverKey && own(this.state.replacedKeys, serverKey)) return true;
    if (latest.version < from.version) return true;
    // Dated before the version this computer trusts, whatever its number: a restore from before it
    // (the version under its own number gone, pruned, nothing else would tell).
    if (from.createdAt && latest.createdAt < from.createdAt) return true;
    if (latest.version === from.version) return !(await this.sameVersion(latest)) && (await this.offLine(latest, from));
    // Newer, but the server's version under this computer's number isn't its own, and is off its
    // line: the server went back to before it (a restore) and was written to since, past its
    // number. (One that is gone, pruned, says nothing: the walk judges what follows.)
    if (!this.state.versionData) return false;
    const ours = await this.fetchVersion(from.version).catch(() => null);
    return !!ours && !(await this.sameVersion(ours)) && (await this.offLine(ours, from));
  }

  /**
   * Whether `other`, the server's version under this computer's number but not its own, is off its
   * line: not sealed with its backup key, or without a computer its version lists (the server lost
   * that version, and with it that computer's joining: a restore). One that lists them all is
   * another computer's, put back after a restore: the walk judges it as a newer one.
   */
  private async offLine(other: KeyBackup, from: Trusted): Promise<boolean> {
    const ring = await this.openWith(other, from.backupKey);
    if (!ring) return true;
    return from.ring.devices.some((d) => !ring.devices.some((x) => x.id === d.id) && !ring.removedDevices.includes(d.id));
  }

  /**
   * Whether a server off this computer's line has gone back (rather than moved on): its account key
   * is one this computer holds, or one it saw replaced, as by its own start over, which a restore
   * lost (it never held the key it started over from).
   */
  private async goneBack(ring: Ring, serverKey: string | null): Promise<boolean> {
    return (await this.holdsKey(ring, serverKey)) || (!!serverKey && !!own(this.state.replacedKeys, serverKey));
  }

  /** Whether `latest` is the version this computer trusts, as far as it can tell (it kept its data's hash). */
  private async sameVersion(latest: KeyBackup): Promise<boolean> {
    const kept = this.state.versionData;
    return !kept || (await dataHash(latest.data)) === kept;
  }

  /**
   * Where a walk to `latest` starts from: `from`, or, when the server's latest has `from`'s number
   * but isn't that version (and opens with its backup key: not diverged), from just before it, so
   * it is judged like any newer one. It is another computer's under that number (one that put its
   * version back after a restore), which this computer would otherwise take for its own.
   */
  private async walkFrom(latest: KeyBackup, from: Trusted): Promise<Trusted> {
    return latest.version === from.version && !(await this.sameVersion(latest)) ? { ...from, version: from.version - 1 } : from;
  }

  /**
   * Whether the server's latest version seals again a computer this one removed (lostRemoval): the
   * person removes it again (an approved removal), which ordinary writes wait for (RemovalLost).
   */
  private async noteLostRemoval(latest: KeyBackup, trusted: Trusted, checked = true): Promise<void> {
    const id = this.lostRemovals(latest, trusted.ring)[0];
    if (id) {
      const listed = (await this.openWith(latest, trusted.backupKey))?.devices.find((d) => d.id === id);
      this.lostRemoval = { id, name: listed?.name ?? "A computer you removed" };
      this.alert = "removal-lost";
      // That computer holds the version's account key: this one never sends with it nor puts it
      // back (a server gone back again), whatever it trusts later; removing it again replaces it.
      // Only from a version this computer checked: one it can't (its seals may be any bytes the
      // server made) is removed again all the same, but marks no key for good.
      const key = await wireKeyId(latest.publicKey);
      const local = this.state;
      if (checked && key && !own(local.exposedKeys, key)) {
        setOwn((local.exposedKeys ??= {}), key, this.lostRemoval);
        await this.save().catch(() => {});
      }
    } else {
      // A key such a computer holds is still this computer's: it is removed again all the same.
      this.lostRemoval = this.exposure(trusted.ring.current);
      if (this.lostRemoval) this.alert = "removal-lost";
      else if (this.alert === "removal-lost") this.alert = null;
    }
    this.changed();
  }

  /** Raises the backup alert (a tampering one stays over a lesser one), kept until dismissed. */
  private raise(alert: "untrusted-backup" | "tampered"): void {
    if (alert === "untrusted-backup" && this.alert === "tampered") return;
    this.alert = alert;
    if (this.local) {
      this.local.alert = alert;
      if (alert === "untrusted-backup") this.local.untrustedSince = this.local.version;
      void this.save().catch(() => {});
    }
    this.changed();
  }

  /** Whether `ring` holds the key with id `id`. */
  private async holdsKey(ring: Ring, id: string | null): Promise<boolean> {
    if (!id) return false;
    for (const key of ring.keys) if ((await storedKeyId(key)) === id) return true;
    return false;
  }

  /** Carries on with what this computer has: the ring if it trusts one, else its own key. */
  private async carryOn(): Promise<void> {
    const local = this.state;
    if (local.ring && local.backupKey) return this.useRing(this.withPending(local.ring), "ready");
    if (local.ring) return this.lock();
    if (local.installKey) return this.useKeys([local.installKey], local.installKey, "unset");
  }

  /**
   * The key backup route is a 404. A computer that never held the ring is 0.6. One that holds it
   * keeps its keys and pins whatever the server says, and uploads the account's key as 0.6 does,
   * so 0.6 apps keep encrypting to it. Only a server that also answers 404 to the other newer
   * routes is taken for one from before key backups: otherwise this is an error.
   */
  private async startOnOldServer(): Promise<void> {
    const local = this.state;
    if (!local.ring) return this.startLegacy();
    const ring = this.withPending(local.ring);
    const current = await this.findKey(ring, ring.current);
    await this.api.setPublicKey(toWireKey(current.publicKey)).catch(() => {});
    const old = await this.api.getPublicKeys(this.userId).then(() => false, (e: unknown) => statusOf(e) === 404);
    await this.useRing(ring, old ? "legacy" : "ready");
  }

  /** As 0.6: the install's key from `flux-crypto`, uploaded on every start. */
  private async startLegacy(): Promise<void> {
    let pair = await readLegacyIdentity(this.idb);
    if (!pair) {
      pair = await newStoredKey();
      await writeLegacyIdentity(this.idb, pair);
    }
    const key = { ...pair, addedAt: nowIso() };
    await this.useKeys([key], key, "legacy");
    await this.api.setPublicKey(toWireKey(key.publicKey)).catch(() => {});
  }

  private async startUnset(): Promise<void> {
    const install = await this.claimInstallKey(true);
    await this.useKeys([install, ...(this.state.ring?.keys ?? [])], install, "unset");
    // As 0.6 does until the account has a backup. 409 means it got one meanwhile, elsewhere.
    await this.api.setPublicKey(toWireKey(install.publicKey)).catch((e: unknown) => {
      if (statusOf(e) === 409) void this.start();
    });
  }

  /**
   * This computer's own key for the account: its 0.6 identity, unless another account signed in
   * here took that first (one install key was everyone's in 0.6), else a new key when `make`. An
   * account that didn't get the 0.6 identity still reads its own 0.6 messages here with it.
   */
  private async claimInstallKey(make: true): Promise<StoredKey>;
  private async claimInstallKey(make: false): Promise<StoredKey | null>;
  private async claimInstallKey(make: boolean): Promise<StoredKey | null> {
    const local = this.state;
    if (local.installKey) return local.installKey;
    let key: StoredKey | null = null;
    if (await claimLegacyIdentity(this.idb, this.userId)) {
      const pair = await readLegacyIdentity(this.idb);
      if (pair) key = { ...pair, addedAt: nowIso() };
    } else if (!local.legacyKey) {
      const pair = await readLegacyIdentity(this.idb);
      if (pair) {
        local.legacyKey = { ...pair, addedAt: nowIso() };
        await this.save();
      }
    }
    if (!key && make) key = await newStoredKey();
    if (key) {
      local.installKey = key;
      await this.save();
    }
    return key;
  }

  private async lock(): Promise<void> {
    const local = this.state;
    this.ring = local.ring;
    await this.useKeys([...(local.ring?.keys ?? []), ...(local.installKey ? [local.installKey] : [])], null, "locked");
  }

  /**
   * A removed computer comes back as a new one. Its old id stays among the removals it knows, so
   * what it writes next (starting over, say) keeps that removal, as every computer's ring does.
   */
  private async comeBackAsNew(): Promise<void> {
    const local = this.state;
    const old = local.deviceId;
    Object.assign(local, await newDevice());
    local.removedDevices = [...new Set([...(local.removedDevices ?? []), old])];
  }

  /**
   * Tells the server this computer started; one removed comes back as a new computer. A claim
   * refused as one new computer too many today (429) is made again before this computer next
   * writes (claimedNow).
   */
  private touch(): void {
    const local = this.local;
    if (!local) return;
    const claim = () => this.claimSession().then((c) => this.api.touchDevice(local.deviceId, c));
    this.claimRefused = false;
    this.claimed = claim().catch(async (e: unknown) => {
      if (statusOf(e) === 429) this.claimRefused = true;
      if (statusOf(e) !== 410) return;
      // Removed: this computer comes back as a new one, and says so.
      await this.comeBackAsNew();
      await this.save();
      await claim().catch((again: unknown) => {
        if (statusOf(again) === 429) this.claimRefused = true;
      });
    });
  }

  /**
   * Waits for this computer's claim of its session, and makes it again if the server refused it as
   * one new computer too many today: the server lets a session that proved the password (signed in
   * with it, or entered it since, as unlocking does) claim on its own allowance, so a new computer
   * signed in another way is let in once the password is entered on it. Refused again, it throws.
   */
  private async claimedNow(): Promise<void> {
    await this.claimed;
    const local = this.local;
    if (!this.claimRefused || !local) return;
    const refused = await this.api.touchDevice(local.deviceId, await this.claimSession()).then(() => null, (e: unknown) => ({ e }));
    if (refused && statusOf(refused.e) === 429) throw new Error("Too many new computers joined your account today. Try again tomorrow.");
    if (refused) throw refused.e;
    this.claimRefused = false;
  }

  /**
   * This computer's claim that the session is it: its signing key, and its signature over the
   * account, the computer and the session. Another session can't say it is this computer.
   */
  private async claimSession(): Promise<DeviceClaim> {
    const local = this.state;
    const statement = utf8(JSON.stringify(["flux-dm-session-v1", this.userId, local.deviceId, await this.api.sessionHash()]));
    return { signingKey: btoa(JSON.stringify(local.signingKey.publicKey)), proof: await sign(local.signingKey.privateKey, statement) };
  }

  // ---- Trusting versions ----

  /**
   * One version by its number. A backup the server answers with under another number (an older
   * one replayed, say) is no answer: it counts as missing.
   */
  private fetchVersion(version: number): Promise<KeyBackup | null> {
    return this.api.getKeyBackup(version).then(
      ({ backup }) => (backup && backup.version === version ? backup : null),
      (e: unknown) => (statusOf(e) === 404 ? null : Promise.reject(e)),
    );
  }

  /** The version this computer trusts, from its record. */
  private async trustedVersion(): Promise<Trusted | null> {
    const local = this.state;
    if (!local.ring || !local.backupKey) return null;
    if (!local.sealedKey) local.sealedKey = (await this.fetchVersion(local.version).catch(() => null))?.sealedKey ?? null;
    if (!local.sealedKey) return null;
    return { ring: local.ring, backupKey: fromBase64(local.backupKey), sealedKey: local.sealedKey, version: local.version, createdAt: local.versionAt };
  }

  /** A version's ring with `backupKey`, if that opens it and it is sound. */
  private async openWith(backup: KeyBackup, backupKey: Uint8Array): Promise<Ring | null> {
    const jwk = parseWireKey(backup.publicKey);
    if (!jwk) return null;
    try {
      return await soundRing(await openRing(backup.data, backupKey, this.userId, backup.version, await keyId(jwk)));
    } catch {
      return null;
    }
  }

  /**
   * Whether a version can be trusted after `trusted`: sealed with the backup key this computer
   * holds, or signed by one of the account's computers in `trusted`'s ring (as this computer
   * took them in, with the keys it first saw) that it removed. A computer that is a `member`
   * opens a new backup key with its device key. Such a version with nothing sealed for this
   * computer replaces it only if it changes the account key, as removing a computer and starting
   * over do (with an approval), or, for a computer joining, the recovery key's seal: otherwise
   * it locks nobody out, and this computer keeps its keys.
   */
  private async judge(backup: KeyBackup, trusted: Trusted, member: boolean): Promise<Verdict> {
    const same = await this.openWith(backup, trusted.backupKey);
    if (same) return { kind: "open", ring: same, backupKey: trusted.backupKey };
    const writer = trusted.ring.devices.find((d) => d.id === backup.writer && !trusted.ring.removedDevices.includes(d.id));
    if (!writer?.signingKey || !(await this.signedBy(backup, writer.signingKey))) return { kind: "untrusted" };
    const local = this.state;
    // A computer the ring it trusts doesn't list (removed, it came back as a new one while this
    // walk began) isn't a member: nothing sealed for it is its removal, not its being left out.
    member &&= trusted.ring.devices.some((d) => d.id === local.deviceId);
    const sealed = own(backup.deviceKeys, local.deviceId);
    if (member && sealed) {
      try {
        const backupKey = await openForDevice(sealed, local.deviceKey.privateKey, this.userId, local.deviceId, backup.version);
        const ring = await this.openWith(backup, backupKey);
        if (ring) return { kind: "open", ring, backupKey };
      } catch {
        // A seal for this computer that doesn't open: nothing to take from it.
      }
      return { kind: "untrusted" };
    }
    const newKey = (await wireKeyId(backup.publicKey)) !== trusted.ring.current;
    const newRecoveryKey = !member && backup.sealedKey !== trusted.sealedKey;
    return newKey || newRecoveryKey ? { kind: "excluded" } : { kind: "untrusted", leftOut: member };
  }

  /** Whether `backup` carries its writer's signature by `signingKey`. */
  private async signedBy(backup: KeyBackup, signingKey: JsonWebKey): Promise<boolean> {
    if (!backup.writer || !backup.signature) return false;
    return verifyVersion({
      userId: this.userId, version: backup.version, writer: backup.writer, publicKey: backup.publicKey, sealedKey: backup.sealedKey,
      deviceKeys: backup.deviceKeys, data: backup.data,
    }, backup.signature, signingKey).catch(() => false);
  }

  /** Whether a computer's entry carries its own signature, by the signing key it names. */
  private async selfSigned(d: RingDevice): Promise<boolean> {
    return !!d.signingKey && d.proof !== undefined && (await verify(d.signingKey, d.proof, deviceStatement(this.userId, d)).catch(() => false));
  }

  /** The computers this one has taken in, with the keys it first saw (its own as they are). */
  private knownHere(): Record<string, KnownDevice> {
    const local = this.state;
    return { ...local.knownDevices, [local.deviceId]: { publicKey: local.deviceKey.publicKey, signingKey: local.signingKey.publicKey } };
  }

  /**
   * A version's ring as this computer takes it. A computer it has taken in keeps the keys it
   * first saw, whatever the version says (other keys are tampering): one still in the ring (a
   * stolen one, before it is removed) can't swap another's keys, or this one's, so that a removal
   * seals the new backup key to it, or so that versions it signs pass as another's. A computer it
   * hasn't taken in is taken only from a version that computer wrote and signed itself, with its
   * entry signed by itself (it joined by writing itself in), or, on this computer's first look at
   * the account, from the version its recovery key or link opened, if that seals the backup key
   * for it. Any other computer the version lists is left out (`unverified`): a computer still in
   * the account can't add one of its own. A computer removed from the account never comes back:
   * a version that lists one again, or drops its removal, was tampered with, and the removal
   * stands here. And a removal is taken only from the version that made it: one that changes the
   * account key (only an approved change does) and no longer seals the computer; the version a
   * computer opened, by its seals alone. A computer taken in that a version still seals stays,
   * whatever its ring says. Anything else is tampering, and isn't taken: one ordinary write (a
   * stolen computer's, before its removal) would otherwise drop a computer of the account for good.
   */
  private async screen(
    ring: Ring,
    backup: KeyBackup,
    walk: Walk,
    firstLook: boolean,
    /** For the version a computer already in the account opened: whether `d` wrote itself in in a version the server keeps. */
    wroteItselfIn?: (d: RingDevice) => Promise<boolean>,
    /** On a walk, the ring trusted before this version: what its removals are judged against. */
    previous?: Ring,
    /** On a walk, the computers the version before sealed the backup key for, if known. */
    previousSeals?: () => Promise<Record<string, string> | null>,
  ): Promise<{ ring: Ring; unverified: string[] }> {
    const devices: RingDevice[] = [];
    const unverified: string[] = [];
    const sealed = (id: string) => !!own(backup.deviceKeys, id);
    const changesKey = !previous || ring.current !== previous.current;
    // A removal this computer saw, undone, is tampering, unless the version seals that computer
    // again: only one from before the removal does (the server seals no removed computer), so a
    // restore lost the removal, which is said so (removal-lost) and removed again. Or unless the
    // version is under an account key new here (an approved change this computer had no part in: a
    // start over by a computer that never knew of the removal): the removal stays here all the
    // same, and goes back with this computer's next write. In the version a computer opens (no
    // version before to judge by), a removal of a computer it doesn't list may be one from before
    // that computer joined (a restore): it stays here all the same; listed, it is tampering below.
    const newKey = previous ? changesKey : !(this.state.ring && (await this.holdsKey(this.state.ring, ring.current)));
    const dropped = (id: string) => !ring.removedDevices.includes(id) && !sealed(id) && (!!previous || ring.devices.some((d) => d.id === id));
    if (!newKey && [...walk.removed].some(dropped)) walk.tampered = true;
    // A removal is taken from the version that made it (a new account key, that computer no longer
    // sealed); in any other version it is tampering (it would drop a computer still in), unless it
    // names a computer that this version doesn't list and the one before didn't seal: that drops
    // nobody this computer counts in (a removal a start over didn't know of, brought back by a
    // computer that did; one the version before only listed, waiting to write itself back in,
    // which as removed it never will), and is kept.
    const counted = async (id: string) => ring.devices.some((d) => d.id === id)
      || (!!previous?.devices.some((d) => d.id === id) && own(await previousSeals?.(), id) !== undefined);
    for (const id of ring.removedDevices) {
      if (walk.removed.has(id)) continue;
      if ((changesKey || !(await counted(id))) && !sealed(id)) walk.removed.add(id);
      else walk.tampered = true;
    }
    for (const d of ring.devices) {
      if (walk.removed.has(d.id)) {
        if (!sealed(d.id)) walk.tampered = true;
        continue;
      }
      const k = own(walk.known, d.id);
      if (k) {
        const sameKeys = samePoint(k.publicKey, d.publicKey) && (!k.signingKey || !d.signingKey || samePoint(k.signingKey, d.signingKey));
        if (!sameKeys) {
          walk.tampered = true;
          devices.push({ ...d, publicKey: k.publicKey, signingKey: k.signingKey, proof: k.proof });
          continue;
        }
        // A computer from before signs its entry once it updates: its signing key is taken then.
        if (!k.signingKey && d.signingKey && (await this.selfSigned(d))) setOwn(walk.known, d.id, { ...k, signingKey: d.signingKey, proof: d.proof });
        devices.push(d);
        continue;
      }
      const wroteItself = (backup.writer === d.id && !!d.signingKey && (await this.selfSigned(d)) && (await this.signedBy(backup, d.signingKey)))
        || (!!wroteItselfIn && !!own(backup.deviceKeys, d.id) && (await wroteItselfIn(d)));
      const sealedOnFirstLook = firstLook && !!own(backup.deviceKeys, d.id) && (d.proof === undefined || (await this.selfSigned(d)));
      if (!wroteItself && !sealedOnFirstLook) {
        unverified.push(d.id);
        continue;
      }
      setOwn(walk.known, d.id, { publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: nowIso() });
      walk.joined.push(d);
      devices.push(d);
    }
    for (const d of previous?.devices ?? []) {
      if (walk.removed.has(d.id) || devices.some((x) => x.id === d.id)) continue;
      // Still sealed for, but left out of the ring: it stays. No longer sealed for: it goes, as the
      // version says, but only an approved change (a new account key) unseals one. One the version
      // before only listed, unsealed (its joining lost by a restore, waiting to write itself back
      // in), locks nobody out: a computer that doesn't know it writes it no more.
      if (sealed(d.id)) devices.push(d);
      const prior = !changesKey && !sealed(d.id) && previousSeals ? await previousSeals() : null;
      const wasPending = !!prior && own(prior, d.id) === undefined;
      if (sealed(d.id) || (!changesKey && !wasPending)) walk.tampered = true;
    }
    // A computer listed but neither sealed for nor known, in a version a computer of the account
    // wrote and signed, is that computer's word: one waiting to write itself back in (its joining
    // lost by a restore). It isn't taken in, and isn't tampering. Sealed for, or in a version nobody
    // here can vouch for, it is.
    const writer = own(walk.known, backup.writer);
    if (unverified.some((id) => !sealed(id)) && writer?.signingKey && (await this.signedBy(backup, writer.signingKey))) {
      return { ring: { ...ring, devices, removedDevices: [...walk.removed] }, unverified: unverified.filter(sealed) };
    }
    return { ring: { ...ring, devices, removedDevices: [...walk.removed] }, unverified };
  }

  /**
   * A check of whether a computer wrote itself in, in one of the versions the server keeps (each
   * computer's newest is kept): signed by it, with its entry signed by itself. Versions are
   * fetched once per check.
   */
  private ownVersionFinder(): (d: RingDevice) => Promise<boolean> {
    let kept: Promise<KeyBackup[]> | null = null;
    const versions = () => (kept ??= this.api.listKeyBackups().then(
      async ({ versions: list }) => (await Promise.all(list.map((v) => this.fetchVersion(v.version).catch(() => null)))).filter((b): b is KeyBackup => !!b),
      () => [],
    ));
    return async (d) => {
      if (!d.signingKey || !(await this.selfSigned(d))) return false;
      for (const backup of await versions()) if (backup.writer === d.id && (await this.signedBy(backup, d.signingKey))) return true;
      return false;
    };
  }

  /**
   * The ids of the account's keys this computer holds: `ring`'s, the rings it keeps (trusted and in
   * use), and its install key. Not another account's 0.6 key it reads its own old messages with.
   */
  private async heldKeyIds(ring: Ring): Promise<Set<string>> {
    const local = this.local;
    const keys = [...ring.keys, ...(local?.ring?.keys ?? []), ...(this.ring?.keys ?? []), ...(local?.installKey ? [local.installKey] : [])];
    return new Set(await Promise.all(keys.map(storedKeyId)));
  }

  /** Records when the account's keys were replaced (the earliest time seen for each). */
  private keysReplaced(replaced: Record<string, string>): void {
    const local = this.state;
    const kept = (local.replacedKeys ??= {});
    for (const [id, at] of Object.entries(replaced)) {
      const was = own(kept, id);
      if (!was || at < was) setOwn(kept, id, at);
    }
  }

  /** The computer this one removed that holds account key `keyId`, if one does (noteLostRemoval). */
  private exposure(keyId: string | null | undefined): { id: string; name: string } | null {
    return (keyId && own(this.local?.exposedKeys, keyId)) || null;
  }

  /** The computers this computer has seen removed from the account: its own record, and its ring's. */
  private removedHere(): Set<string> {
    const local = this.state;
    return new Set([...(local.removedDevices ?? []), ...(local.ring?.removedDevices ?? [])]);
  }

  /**
   * Keeps what a walk learned: the computers taken in (announced, except on a computer's first
   * look at the account), and the alert if a version was tampered with.
   */
  private noteWalk(walk: Walk): void {
    const local = this.state;
    const before = local.knownDevices ?? {};
    local.knownDevices = walk.known;
    local.removedDevices = [...new Set([...(local.removedDevices ?? []), ...walk.removed])];
    this.keysReplaced(walk.replaced);
    const joined = walk.firstLook ? [] : walk.joined.filter((d) => !own(before, d.id) && d.id !== local.deviceId);
    if (joined.length) {
      this.joined = [...this.joined, ...joined.map(({ id, name, platform }) => ({ id, name, platform }))];
      local.announced = this.joined;
      void this.save().catch(() => {});
    }
    if (walk.tampered) this.raise("tampered");
    if (joined.length) this.changed();
  }

  /**
   * Walks the versions after `from` to `latest`, keeping the newest it can trust, each judged by
   * the computers as this computer took them in up to there. `opened`: the version a recovery key
   * or a link opened (`from`). On a computer's first look at the account (it has taken in no
   * computer but itself) it takes that version's computers as it seals them; a computer already in
   * the account (unlocking again, as after starting over elsewhere) takes in only computers that
   * wrote themselves in, in that version or in one the server keeps, as on any walk.
   */
  private async catchUp(latest: KeyBackup, from: Trusted, member: boolean, opened?: KeyBackup): Promise<CaughtUp> {
    const local = this.state;
    const firstLook = !!opened && Object.keys(local.knownDevices ?? {}).every((id) => id === local.deviceId);
    const walk: Walk = { known: this.knownHere(), joined: [], tampered: false, firstLook, removed: this.removedHere(), replaced: Object.create(null) as Record<string, string> };
    let trusted = from;
    let unverified: string[] = [];
    // The computers the version before seals the backup key for: as walked, or, for the version
    // the walk starts from, as the server keeps it under that number (this computer's own, or
    // another computer's put back after a restore, which the walk goes on from), signed by a
    // computer this one knows.
    let seals: Record<string, string> | null = opened ? opened.deviceKeys : null;
    const sealsOf = async (t: Trusted): Promise<Record<string, string> | null> => {
      if (seals) return seals;
      const kept = await this.fetchVersion(t.version).catch(() => null);
      const writer = own(walk.known, kept?.writer);
      if (!kept || !writer?.signingKey || !(await this.signedBy(kept, writer.signingKey))) return null;
      return (seals = kept.deviceKeys);
    };
    if (opened) {
      const first = await this.screen(from.ring, opened, walk, firstLook, firstLook ? undefined : this.ownVersionFinder());
      trusted = { ...from, ring: first.ring };
      unverified = first.unverified;
      // A key of the account's the version it opens doesn't send with was replaced no later than
      // that version (by the server's clock): a message sealed with it and dated after is a removed
      // computer's, or the server's, as a computer that saw the replacement knows it is.
      for (const key of from.ring.keys) {
        const id = await storedKeyId(key);
        if (id !== from.ring.current) walk.replaced[id] ??= opened.createdAt;
      }
    }
    // A computer a version seals that wrote itself in in one the walk doesn't open (one before the
    // walk's start: another's under this computer's number, after a restore), the server keeping it.
    const wroteItselfIn = this.ownVersionFinder();
    // The keys this computer holds for the account before the walk, and each walked version's.
    const held = await this.heldKeyIds(from.ring);
    let gap = false;
    let replacedAt: string | undefined;
    for (let v = from.version + 1; v <= latest.version; v++) {
      const backup = v === latest.version ? latest : await this.fetchVersion(v);
      // One dated before the version trusted so far doesn't follow it, whatever its number: it is
      // from a line the server went back to (a restore, the versions under this computer's numbers
      // gone). Judged, it could pass for the change that replaced this computer's key, dated before
      // that key was even made, and hide what it sealed since. As one missing.
      if (!backup || (trusted.createdAt && backup.createdAt < trusted.createdAt)) {
        gap = true;
        continue;
      }
      const verdict = await this.judge(backup, trusted, member);
      if (verdict.kind === "excluded") {
        // Removed under a new account key: the key this computer sent with was replaced then, not
        // when it learns of it (a message sealed with it since is a removed computer's, or the
        // server's).
        if ((await wireKeyId(backup.publicKey)) !== trusted.ring.current) walk.replaced[trusted.ring.current] ??= backup.createdAt;
        return { latest, trusted, state: "excluded", replacedAt: backup.createdAt, ...walk };
      }
      if (verdict.kind === "open") {
        if (verdict.ring.current !== trusted.ring.current) walk.replaced[trusted.ring.current] ??= backup.createdAt;
        // A key that enters this computer's ring in a version that doesn't send with it (a key pair
        // a stolen computer wrote in, never the account's current key) was replaced, here, no later
        // than that version: a message sealed with it and dated after is its maker's, or the
        // server's. One that came in sending (a rotation) is replaced when a version moves on from
        // it, above. Keys merged in from earlier (a computer's 0.6 key, one an old computer brings
        // back after a start over) sealed only what is dated before.
        for (const key of verdict.ring.keys) {
          const id = await storedKeyId(key);
          if (!held.has(id) && id !== verdict.ring.current) walk.replaced[id] ??= backup.createdAt;
          held.add(id);
        }
        const before = trusted;
        const screened = await this.screen(verdict.ring, backup, walk, false, wroteItselfIn, trusted.ring, () => sealsOf(before));
        trusted = { ring: screened.ring, backupKey: verdict.backupKey, sealedKey: backup.sealedKey, version: v, data: backup.data, createdAt: backup.createdAt };
        seals = backup.deviceKeys;
        unverified = screened.unverified;
        gap = false;
        replacedAt = undefined;
      } else {
        if (verdict.leftOut) walk.tampered = true;
        replacedAt ??= backup.createdAt;
      }
    }
    // A computer the newest trusted version lists that never wrote itself in was put there.
    if (unverified.length > 0) walk.tampered = true;
    const state = trusted.version === latest.version ? "current" : gap ? "gap" : "untrusted";
    return { latest, trusted, state, replacedAt, ...walk };
  }

  /**
   * Makes `trusted` the version this computer trusts, and gives it as taken. What no version held
   * yet stays kept apart. Every key of the ring it replaces stays in it: a version that lacks one
   * this computer read with (another computer's, one that put a server back, the one a computer
   * joins from) never costs it that key, even if the write that would bring the key in fails.
   */
  private async adoptVersion(trusted: Trusted): Promise<Trusted> {
    const local = this.state;
    const kept = await addKeys(trusted.ring, [...(local.ring?.keys ?? []), ...(this.ring?.keys ?? [])]);
    trusted = { ...trusted, ring: await this.checkRing(kept) };
    local.ring = trusted.ring;
    const backupKey = toBase64(trusted.backupKey);
    if (local.backupKey && local.backupKey !== backupKey) {
      local.previousBackupKeys = [...(local.previousBackupKeys ?? []).filter((k) => k !== backupKey && k !== local.backupKey), local.backupKey].slice(-KEPT_BACKUP_KEYS);
    }
    local.backupKey = backupKey;
    // The seal it moves on from is kept: a vault key that opens it but not the latest is an old
    // vault (anchor refuses it). One that comes back (Put mine back) is current again.
    if (local.sealedKey && local.sealedKey !== trusted.sealedKey) {
      local.retiredSeals = [...(local.retiredSeals ?? []).filter((s) => s !== local.sealedKey), local.sealedKey].slice(-RETIRED_SEALS);
    }
    if (local.retiredSeals?.includes(trusted.sealedKey)) local.retiredSeals = local.retiredSeals.filter((s) => s !== trusted.sealedKey);
    local.sealedKey = trusted.sealedKey;
    local.version = trusted.version;
    local.versionData = trusted.data ? await dataHash(trusted.data) : undefined;
    local.versionAt = trusted.createdAt;
    // Kept apart only until a version holds them.
    local.contacts = Object.fromEntries(Object.entries(local.contacts).filter(([id, c]) => (own(trusted.ring.contacts, id)?.seenAt ?? "") < c.seenAt));
    local.conversationKeys = Object.fromEntries(Object.entries(local.conversationKeys)
      .map(([dm, keys]) => [dm, keys.filter((k) => !own(trusted.ring.conversationKeys, dm)?.includes(k))] as const)
      .filter(([, keys]) => keys.length > 0));
    await this.save();
    return trusted;
  }

  // ---- Keys in use ----

  private async useKeys(keys: StoredKey[], send: StoredKey | null, mode: DMKeyMode): Promise<void> {
    const seen = new Set<string>();
    const mine: Mine[] = [];
    const legacy = this.local?.legacyKey;
    // The send key first: it is the likeliest for recent messages.
    for (const stored of [...(send ? [send] : []), ...keys, ...(legacy ? [legacy] : [])]) {
      const id = await storedKeyId(stored);
      if (seen.has(id)) continue;
      seen.add(id);
      mine.push({ id, stored, privateKey: await importPrivate(stored.privateKey), publicKey: await importPublic(stored.publicKey) });
    }
    this.mine = mine;
    this.sendKey = send ? mine[0] : null;
    this.mode = mode;
    this.conversations.clear();
    this.changed();
  }

  private async useRing(ring: Ring, mode: DMKeyMode): Promise<void> {
    ring = await this.checkRing(ring);
    this.ring = ring;
    // Its account key is one a computer it removed holds: nothing is sent with it until the person
    // removes that computer again, which the alert offers (after the recovery key, if that is asked).
    const exposed = this.exposure(ring.current);
    if (exposed && this.alert !== "untrusted-backup") {
      this.lostRemoval = exposed;
      this.alert = "removal-lost";
    }
    const install = this.local?.installKey;
    await this.useKeys([...ring.keys, ...(install ? [install] : [])], await this.findKey(ring, ring.current), mode);
  }

  /** `ring` with what this computer knows that no version holds yet. */
  private withPending(ring: Ring): Ring {
    const local = this.local;
    if (!local) return ring;
    return {
      ...ring,
      contacts: mergeContacts(ring.contacts, local.contacts),
      conversationKeys: mergeConversationKeys(ring.conversationKeys, local.conversationKeys),
    };
  }

  private async findKey(ring: Ring, id: string): Promise<StoredKey> {
    for (const key of ring.keys) if ((await storedKeyId(key)) === id) return key;
    throw new Error("the ring has no current key");
  }

  /** Forgets fetched keys and conversation keys (Retry). */
  clearCaches(): void {
    this.theirs.clear();
    this.conversations.clear();
  }

  // ---- Other people's keys ----

  /** Their keys, fetched once; `fresh` fetches them again. */
  private their(userId: string, fresh = false): Promise<Theirs> {
    const cached = this.theirs.get(userId);
    if (cached && !fresh) return cached;
    const info = this.fetchTheirs(userId);
    this.theirs.set(userId, info);
    info.catch(() => this.theirs.delete(userId));
    for (const [dm, entry] of this.conversations) if (entry.userId === userId) this.conversations.delete(dm);
    return info;
  }

  /** Fetches their keys again for messages none opened, once for all of them. */
  private refetch(userId: string): Promise<Theirs> {
    let pending = this.refetching.get(userId);
    if (!pending) {
      pending = this.their(userId, true).finally(() => this.refetching.delete(userId));
      this.refetching.set(userId, pending);
    }
    return pending;
  }

  private async fetchTheirs(userId: string): Promise<Theirs> {
    const history: PublicKeyHistory = this.mode === "legacy"
      ? await this.api.getPublicKey(userId).then(({ publicKey }) => ({ current: publicKey, setUp: false, keys: publicKey ? [{ publicKey }] : [] }))
      : await this.api.getPublicKeys(userId);
    const keys: TheirCurrent[] = [];
    for (const wire of [history.current, ...history.keys.slice(0, MAX_THEIR_KEYS).map((k) => k.publicKey)]) {
      const jwk = wire ? parseWireKey(wire) : null;
      if (!jwk || !wire) continue;
      try {
        const id = await keyId(jwk);
        if (!keys.some((k) => k.id === id)) keys.push({ id, wire, publicKey: await importPublic(jwk) });
      } catch {
        // Not a point on P-256: one bad key doesn't cost the rest.
      }
    }
    const current = history.current ? keys.find((k) => k.wire === history.current) ?? null : null;
    const info = { current, setUp: history.setUp, keys, fetchedAt: Date.now() };
    await this.observe(userId, info);
    return info;
  }

  /** Their account key changed (dm_key_changed): fetch their keys again. */
  async theirKeyChanged(userId: string): Promise<void> {
    // The account's own keys come from its ring, never the server's list (notes to yourself).
    if (userId === this.userId) return;
    await this.their(userId, true).catch(() => {});
    this.changed();
  }

  private conversation(dmChannelId: string, otherUserId: string): Promise<Conversation> {
    let entry = this.conversations.get(dmChannelId);
    if (!entry) {
      const conv = this.buildConversation(dmChannelId, otherUserId);
      entry = { userId: otherUserId, conv };
      this.conversations.set(dmChannelId, entry);
      conv.catch(() => this.conversations.delete(dmChannelId));
    }
    return entry.conv;
  }

  private async buildConversation(dmChannelId: string, otherUserId: string): Promise<Conversation> {
    const info = await this.their(otherUserId);
    const direct: CryptoKey[] = [];
    for (const raw of own(this.conversationKeys(), dmChannelId) ?? []) {
      if (!isConversationKey(raw)) continue;
      try {
        direct.push(await importAesKey(fromBase64(raw), true));
      } catch {
        // Skipped: one bad key doesn't cost the conversation.
      }
    }
    // Only keys counted for them here: the server's word that a key is their current one isn't
    // enough, nor another computer's. Keys that opened their messages before come too, whatever
    // the server lists now.
    const known = this.contact(otherUserId);
    const trusted = this.counted(otherUserId, known);
    const theirs = trusted ? info.keys.filter((k) => trusted.has(k.id)) : [...info.keys];
    for (const wire of known?.opened ?? []) {
      const jwk = parseWireKey(wire);
      if (!jwk) continue;
      const id = await keyId(jwk).catch(() => null);
      if (!id || (trusted && !trusted.has(id)) || theirs.some((k) => k.id === id)) continue;
      const publicKey = await importPublic(jwk).catch(() => null);
      if (publicKey) theirs.push({ id, wire, publicKey });
    }
    const untrusted = trusted ? info.keys.filter((k) => !theirs.includes(k)) : [];
    return new Conversation(dmChannelId, this.mine, theirs, direct, untrusted);
  }

  private conversationKeys(): Record<string, string[]> {
    const local = this.local;
    return mergeConversationKeys(mergeConversationKeys(local?.ring?.conversationKeys ?? {}, this.ring?.conversationKeys ?? {}), local?.conversationKeys ?? {});
  }

  // ---- Reading and sending ----

  /**
   * A message's text, or a placeholder when no key it may be read with opens it: one that says so
   * plainly when the server marked it as sent by an old app (0.6) after its account set up.
   */
  async decrypt(
    dmChannelId: string,
    otherUserId: string,
    message: Pick<DMMessage, "id" | "senderId" | "ciphertext" | "mlsEpoch" | "createdAt" | "fromOldApp">,
  ): Promise<string> {
    // A v2 message names the id it was sent under: under another, it is a copy (the server can
    // show a message again, but not under its own id twice).
    const header = messageHeader(message.ciphertext);
    if (header && header.id !== message.id) return COPIED;
    if (this.mine.length === 0) return KEY_UNAVAILABLE;
    if (otherUserId === this.userId) return this.readNote(dmChannelId, message);
    const reading = { messageId: message.id, senderId: message.senderId, me: this.userId };
    let mine: string | null = null;
    const read = async () => {
      const conv = await this.conversation(dmChannelId, otherUserId);
      const found = await conv.openWith(message.ciphertext, reading);
      if (found) {
        mine = found.mine;
        return found.text;
      }
      const forged = await conv.openUntrusted(message.ciphertext, reading);
      if (forged) await this.flagUnknownKey(otherUserId, forged.keyId);
      return null;
    };
    let opened = await read().catch(() => undefined);
    if (opened === undefined) return KEY_UNAVAILABLE;
    if (opened === null) {
      // Perhaps sent with a key of theirs this computer hasn't fetched (a 0.6 computer of theirs just started).
      const info = await this.their(otherUserId).catch(() => null);
      if (info && Date.now() - info.fetchedAt > REFETCH_AFTER_MS) {
        await this.refetch(otherUserId).catch(() => null);
        opened = await read().catch(() => null);
      }
    }
    if (opened === null) return message.fromOldApp ? FROM_OLD_APP : DECRYPTION_FAILED;
    // Sent from a sign-in that wasn't one of its account's computers (as the server marks it):
    // whatever key opens it, it isn't shown as theirs.
    if (message.fromOldApp) return FROM_OLD_APP;
    // Sealed with a key of this account's after another replaced it (a removal, starting over):
    // only a computer removed with that key, or the server, makes those. But a 0.6 contact's app
    // seals v1 to the key it fetched until it restarts, so a v1 message from someone not set up
    // is shown all the same (the server can pass any v1 message off as theirs anyway).
    const replaced = own(this.local?.replacedKeys, mine);
    const vouched = !!header || message.senderId === this.userId || !!this.contact(otherUserId)?.setUp;
    if (replaced && message.createdAt > replaced && vouched) return AFTER_REPLACED;
    await this.keepOpened(dmChannelId, otherUserId).catch(() => {});
    // They say, where the server can't change it, that they set up (v2's flag, or their own mark in
    // v1's text): from now on, for good, with the key their message was sealed with. A mark that is
    // someone else's (pasted from a message of theirs) says nothing, and isn't shown either.
    const mark = header ? { text: opened, marked: false } : await readMark(opened, message.senderId);
    if (message.senderId === otherUserId && (header?.setUp || mark.marked)) {
      const sealedWith = header ? header.from : (await this.conversation(dmChannelId, otherUserId)).openedWith();
      if (sealedWith) await this.setUpSeen(otherUserId, sealedWith).catch(() => {});
    }
    return mark.text;
  }

  /**
   * Encrypts with this account's current key and the other person's current key. While a change of
   * a set-up person's key waits for the person here, it refuses (SendHeld). To a set-up person as
   * v2, naming a new message id (the server stores it under that id, crypto.ts messageHeader); to
   * someone not set up (their 0.6 apps read v1 only), or through a server from before, as v1.
   */
  async encrypt(dmChannelId: string, otherUserId: string, text: string): Promise<string> {
    if (this.mode === "locked") throw new DMKeysLocked();
    if (otherUserId === this.userId) return this.writeNote(dmChannelId, text);
    const mine = this.sendKey;
    if (!mine) throw new Error("No DM key yet");
    // A key a computer this one removed holds (its removal lost by a restore): removed again first.
    if (this.exposure(mine.id)) throw new RemovalLost();
    // The server would drop it (ws/handler/dm.rs): this computer is put back in first.
    if (!this.sealedHere) throw new NotSealed(this.serverBehind);
    const info = await this.their(otherUserId, this.stale.delete(otherUserId));
    if (this.changeWaits(otherUserId, info)) throw new SendHeld();
    // The server's key for this account being another is news only when the server isn't behind.
    if (this.serverCurrent && mine.id !== this.serverCurrent && !this.serverBehind) throw new KeyOutOfDate();
    const target = await this.sendTarget(otherUserId, info);
    if (!target) throw new Error("The other person has no DM key yet");
    const conv = await this.conversation(dmChannelId, otherUserId);
    const key = await conv.pairKey(mine, target);
    const setUp = info.setUp || !!this.contact(otherUserId)?.setUp;
    // v1 only to someone not set up (their 0.6 apps read nothing else), and never from a computer
    // that holds the ring to someone set up, even if the server says it predates key backups.
    if (this.mode === "legacy" && setUp && this.state.ring) throw new ServerTooOld();
    const v2 = this.mode !== "legacy" && setUp;
    const header = { id: newMessageId(), from: mine.id, to: target.id, setUp: this.mode === "ready" };
    // To someone the server says isn't set up, a set-up account says it is in v1's text (setUpMark).
    const sealed = v2
      ? await encryptV2(text, key, { dmChannelId, senderId: this.userId }, header)
      : await sealMessage(this.mode === "ready" ? (await setUpMark(this.userId)) + text : text, key);
    await this.keep(otherUserId, target.wire);
    return sealed;
  }

  // ---- Notes to yourself ----

  /**
   * The conversation of a note to yourself (docs/E2EE.md, "Notes to yourself"): the account's own
   * keys on both sides, and nothing else: no key the server lists for the account, nor a re-shared
   * one, nor another account's 0.6 key that this one reads its own old messages with here
   * (local.legacyKey: that account holds it too). A note opens only with a key whose private half
   * the account's ring, or this computer's install key, holds. Rebuilt when the keys change
   * (useKeys clears it).
   */
  private noteConversation(dmChannelId: string): Promise<Conversation> {
    let entry = this.conversations.get(dmChannelId);
    if (!entry || entry.userId !== this.userId) {
      const conv = this.buildNotes(dmChannelId);
      entry = { userId: this.userId, conv };
      this.conversations.set(dmChannelId, entry);
      conv.catch(() => this.conversations.delete(dmChannelId));
    }
    return entry.conv;
  }

  private async buildNotes(dmChannelId: string): Promise<Conversation> {
    const local = this.local;
    const keys = [...(this.ring?.keys ?? []), ...(local?.ring?.keys ?? []), ...(local?.installKey ? [local.installKey] : [])];
    const own = new Set(await Promise.all(keys.map(storedKeyId)));
    const mine = this.mine.filter((m) => own.has(m.id));
    return new Conversation(dmChannelId, mine, mine.map(({ id, publicKey }): TheirKey => ({ id, publicKey })));
  }

  /**
   * A note to yourself, as only this account writes one: v2, from this account, sealed with one of
   * its keys to that same key. A v1 message names no key and can be shown again under another id,
   * so a note never is one. Like any message, one sealed with a key after a version replaced it
   * isn't shown: whoever had that key then (a removed computer, an old password) could have made it.
   */
  private async readNote(dmChannelId: string, message: Pick<DMMessage, "id" | "senderId" | "ciphertext" | "createdAt" | "fromOldApp">): Promise<string> {
    const header = messageHeader(message.ciphertext);
    if (!header || message.senderId !== this.userId || header.from !== header.to) return message.fromOldApp ? FROM_OLD_APP : DECRYPTION_FAILED;
    const conv = await this.noteConversation(dmChannelId).catch(() => null);
    if (!conv?.holds(header.from)) return KEY_UNAVAILABLE;
    const text = await conv.open(message.ciphertext, { messageId: message.id, senderId: this.userId, me: this.userId }).catch(() => null);
    if (text === null || message.fromOldApp) return message.fromOldApp ? FROM_OLD_APP : DECRYPTION_FAILED;
    const replaced = own(this.local?.replacedKeys, header.from);
    if (replaced && message.createdAt > replaced) return AFTER_REPLACED;
    return text;
  }

  /**
   * Seals a note to yourself with the account's current key to itself, so every computer that
   * holds the account's keys reads it and nothing else does. Only from a computer that holds the
   * ring (the server takes notes only under the key its latest version names, ws/handler/dm.rs):
   * not one locked, not set up, or behind a server from before key backups.
   */
  private async writeNote(dmChannelId: string, text: string): Promise<string> {
    if (this.mode === "legacy") throw new ServerTooOld();
    if (this.mode !== "ready") throw new NotesNeedKeys();
    const mine = this.sendKey;
    if (!mine) throw new NotesNeedKeys();
    if (this.exposure(mine.id)) throw new RemovalLost();
    if (!this.sealedHere) throw new NotSealed(this.serverBehind);
    // The server's latest version names another key: it would refuse the note.
    if (this.serverCurrent && mine.id !== this.serverCurrent) throw this.serverBehind ? new ServerBehind() : new KeyOutOfDate();
    const conv = await this.noteConversation(dmChannelId);
    const key = await conv.pairKey(mine, mine);
    const header = { id: newMessageId(), from: mine.id, to: mine.id, setUp: true };
    return encryptV2(text, key, { dmChannelId, senderId: this.userId }, header);
  }

  /**
   * The key of theirs to seal to: their current one, unless the server names an older key of a
   * set-up person's than the one accepted here (a server gone back, or one pretending to be): then
   * the accepted one, which they still hold, and never the older, which a computer they removed may.
   */
  private async sendTarget(userId: string, info: Theirs): Promise<TheirCurrent | null> {
    if (!info.current || !this.wentBack(userId, info)) return info.current;
    // Only an accepted entry that names its own key: one that doesn't is dropped, and nothing is
    // sealed to them this time (the next send judges again, by what this computer keeps then).
    const known = await this.keptContact(userId);
    const jwk = known && parseWireKey(known.publicKey);
    if (!known || !jwk) throw new SendHeld();
    return { id: known.keyId, wire: known.publicKey, publicKey: await importPublic(jwk) };
  }

  /**
   * The server names, as a set-up person's current key, an older key of theirs than the one
   * accepted here: one kept for them, or one this computer saw them move on from (local.movedOn).
   */
  private wentBack(userId: string, info: Theirs | null): boolean {
    const known = this.contact(userId);
    if (!known?.setUp || !info?.current || info.current.id === known.keyId) return false;
    return !!this.counted(userId, known)?.has(info.current.id) || !!own(this.local?.movedOn, userId)?.includes(info.current.id);
  }

  /** The keys kept for someone, as candidates: accepted, opened, and (set up) seen in their history. */
  private async keptKeys(userId: string): Promise<TheirKey[]> {
    const known = this.contact(userId);
    if (!known) return [];
    const info = await this.their(userId).catch(() => null);
    const counted = this.counted(userId, known) ?? new Set<string>();
    const ids = known.setUp ? counted : new Set([known.keyId]);
    const out: TheirKey[] = (info?.keys ?? []).filter((k) => ids.has(k.id));
    for (const wire of [known.publicKey, ...(known.opened ?? [])]) {
      const jwk = parseWireKey(wire);
      const id = jwk && (await keyId(jwk).catch(() => null));
      if (!jwk || !id || !counted.has(id) || out.some((k) => k.id === id)) continue;
      const publicKey = await importPublic(jwk).catch(() => null);
      if (publicKey) out.push({ id, publicKey });
    }
    return out;
  }

  /**
   * A message of theirs that a key kept for them opened says they set up: they are taken as set up
   * here, whatever the server says from now on, so a change of their key warns. The key pinned is
   * the one their message was sealed with (`keyId`), not the one accepted here: while they weren't
   * set up a server could have swapped that one quietly. If the server names another key as theirs
   * now, that is a change, which waits for the person.
   */
  private async setUpSeen(userId: string, keyId: string): Promise<void> {
    const known = await this.keptContact(userId);
    if (!known || known.setUp) return;
    const info = await this.their(userId).catch(() => null);
    const wire = info?.keys.find((k) => k.id === keyId)?.wire ?? (await this.keptWire(known, keyId));
    if (!wire) return;
    const seen = [...new Set([...(known.seen ?? []), known.keyId, keyId])];
    const pinned: ContactKey = { ...known, keyId, publicKey: wire, setUp: true, seenAt: after(known), seen };
    await this.remember(userId, pinned);
    if (info?.current && info.current.id !== keyId) {
      this.notices.set(userId, {
        userId, kind: "changed",
        contact: { keyId: info.current.id, publicKey: info.current.wire, setUp: true, seenAt: after(pinned), seen, ...(known.opened && { opened: known.opened }) },
      });
    }
    this.changed();
  }

  /**
   * The key kept for `known` (the accepted one, or one that opened their messages) whose id is
   * `keyId`, as the server hands it out: by the key's own id, never by what the entry says it is.
   */
  private async keptWire(known: ContactKey, keyId: string): Promise<string | null> {
    for (const wire of [known.publicKey, ...(known.opened ?? [])]) if ((await wireKeyId(wire)) === keyId) return wire;
    return null;
  }

  /** Keeps the key of theirs that opened the conversation's last message with them. */
  private async keepOpened(dmChannelId: string, otherUserId: string): Promise<void> {
    const id = (await this.conversation(dmChannelId, otherUserId)).openedWith();
    if (!id) return;
    const known = await this.keptContact(otherUserId);
    if (!known) return;
    const info = await this.theirs.get(otherUserId)?.catch(() => null);
    const wire = info?.keys.find((k) => k.id === id)?.wire ?? (await this.keptWire(known, id));
    if (wire) await this.keep(otherUserId, wire);
  }

  /**
   * Adds one of their keys to the ones kept for them (`opened`), if it isn't there yet: on this
   * computer now, in the backup with its next write.
   */
  private async keep(userId: string, wire: string): Promise<void> {
    const known = await this.keptContact(userId);
    if (!known || known.opened?.includes(wire)) return;
    await this.remember(userId, { ...known, opened: [...(known.opened ?? []), wire].slice(-MAX_OPENED), seenAt: after(known) }, false);
  }

  /**
   * A set-up person's current key isn't the one accepted here: their change waits for the person.
   * An older key of theirs named again isn't a change (sendTarget seals to the accepted one).
   */
  private changeWaits(userId: string, info: Theirs | null): boolean {
    const known = this.contact(userId);
    if (this.notices.get(userId)?.kind === "changed") return true;
    return !!known?.setUp && !!info?.current && info.current.id !== known.keyId && !this.wentBack(userId, info);
  }

  // ---- Writing the backup ----

  /** `base` with what this computer knows: keys, people's keys, re-shared keys, removals. */
  private async mergeLocal(base: Ring, rings: (Ring | null)[] = [this.ring, this.local?.ring ?? null]): Promise<Ring> {
    const local = this.state;
    const known = rings.filter((r): r is Ring => r !== null);
    return mergeRings(base, {
      keys: [...known.flatMap((r) => r.keys), ...(local.installKey ? [local.installKey] : [])],
      contacts: known.reduce((all, r) => mergeContacts(all, r.contacts), local.contacts),
      conversationKeys: known.reduce((all, r) => mergeConversationKeys(all, r.conversationKeys), local.conversationKeys),
      removedDevices: known.flatMap((r) => r.removedDevices),
    });
  }

  /** The ring with this computer in it, with its signing key. */
  /** The ring with this computer in it as it really is: its own keys, signed by itself. */
  private async withThisDevice(ring: Ring): Promise<Ring> {
    const local = this.state;
    const keys = { id: local.deviceId, publicKey: local.deviceKey.publicKey, signingKey: local.signingKey.publicKey };
    const listed = ring.devices.find((d) => d.id === local.deviceId);
    if (listed && samePoint(listed.publicKey, keys.publicKey) && samePoint(listed.signingKey, keys.signingKey) && listed.proof) return ring;
    const proof = await sign(local.signingKey.privateKey, deviceStatement(this.userId, keys));
    if (listed) return { ...ring, devices: ring.devices.map((d) => (d.id === local.deviceId ? { ...d, ...keys, proof } : d)) };
    const device: RingDevice = { ...keys, ...(await this.device()), addedAt: nowIso(), proof };
    return { ...ring, devices: [...ring.devices, device] };
  }

  /**
   * A ring this computer goes on with, as it knows the account: its computers as it took them in,
   * with the keys it first saw (a computer it hasn't taken in is left out: versions bring them in,
   * catchUp), and the keys it accepted for people. A computer whose keys differ raises the alert.
   * A record from before computers were remembered here takes the ring's as they are, unless an
   * entry carries a signature its own signing key didn't make. A sighting of someone dated in the
   * future (it would win every merge for good) gives way to what this computer had. And another
   * computer's change of a key accepted here isn't taken as it is: this computer keeps the key it
   * accepted, and, if the change is newer, tells the person as when the server shows a new key, so
   * nothing goes to the new key until they accept it here (a computer about to be removed can't
   * leave a key behind that a server hands out later). Nor are keys it lists for them besides
   * the accepted one: only the ones this computer counts for them stay in its ring (and in what it
   * writes), so one a computer about to be removed adds opens nothing here, then or after. Nor is an
   * entry that doesn't name its own key (namesItsKey), and one this computer kept goes (dropPlanted):
   * the alert says so.
   */
  private async checkRing(ring: Ring): Promise<Ring> {
    const local = this.state;
    const first = !local.knownDevices || Object.keys(local.knownDevices).length === 0;
    const known = this.knownHere();
    // A removal is for good: every ring this computer goes on with, or writes, keeps them all.
    const removed = new Set([...this.removedHere(), ...ring.removedDevices]);
    local.removedDevices = [...removed];
    const devices: RingDevice[] = [];
    let tampered = false;
    for (const d of ring.devices) {
      if (removed.has(d.id)) continue;
      const k = own(known, d.id);
      if (k) {
        const sameKeys = samePoint(k.publicKey, d.publicKey) && (!k.signingKey || !d.signingKey || samePoint(k.signingKey, d.signingKey));
        if (!sameKeys) tampered = true;
        devices.push(sameKeys ? d : { ...d, publicKey: k.publicKey, signingKey: k.signingKey, proof: k.proof });
        continue;
      }
      if (!first) continue;
      if (d.proof !== undefined && !(await this.selfSigned(d))) {
        tampered = true;
        continue;
      }
      setOwn(known, d.id, { publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: nowIso() });
      devices.push(d);
    }
    if (first) local.knownDevices = known;
    // What this computer keeps for someone that doesn't name its own key (kept before it checked) goes first.
    await this.dropPlanted();
    const had = this.contacts();
    const contacts: Record<string, ContactKey> = {};
    const listed = this.serverListing();
    const refresh: string[] = [];
    // Whom this computer kept an entry for from the version before: a version that leaves one out
    // (a computer that couldn't take another's entry, so wrote none) costs nobody what it keeps,
    // and this computer writes it back (write).
    const before = local.ring?.contacts ?? {};
    for (const id of new Set([...Object.keys(ring.contacts), ...Object.keys(before)])) {
      // What a computer removed since kept for them is nobody's word any more. What this computer
      // holds of it, it took (the server listed the key then): it stays, as this computer's own,
      // so the keys of theirs it opened messages with stay too, whatever the server lists now.
      let mine: ContactKey | undefined = own(had, id);
      if (mine?.by && mine.by !== local.deviceId && removed.has(mine.by)) mine = await this.signedContact(id, mine);
      // An entry that doesn't name its own key is never taken: what this computer keeps stays.
      const entry = own(ring.contacts, id);
      const planted = !!entry && !(await namesItsKey(entry));
      if (planted) tampered = true;
      const offered = (planted ? undefined : entry) ?? mine;
      if (!offered) continue;
      // Another computer's entry is taken only if a computer of the account vouches for it (signed,
      // not removed), and, if it changes what this one keeps, the server lists its key for them: a
      // key a stolen computer makes up, or writes in another's name, isn't taken.
      const differs = !mine || offered.keyId !== mine.keyId || offered.setUp !== mine.setUp;
      const takeable = offered === mine || (differs ? await this.takeable(id, offered, removed, listed) : await this.vouched(id, offered, removed));
      let taken: ContactKey | undefined = takeable ? offered : mine;
      if (this.firstLook && takeable && !!entry && !planted) {
        // On its first look at the account, the account's entry wins over what this computer saw
        // of them before (from the server alone, while locked): a lying server's key, taken on a
        // first sighting, doesn't override it. The keys of theirs it opened or sealed to stay.
        delete local.contacts[id];
        if (local.contactKeys) delete local.contactKeys[id];
        this.notices.delete(id);
        const opened = [...new Set([...(offered.opened ?? []), ...(mine?.opened ?? [])])].slice(-MAX_OPENED);
        taken = opened.length ? { ...offered, opened } : offered;
        mine = undefined;
      } else if (takeable && fromTheFuture(offered)) {
        taken = mine;
      } else if (takeable && mine && offered.keyId !== mine.keyId && (mine.setUp || offered.setUp)) {
        // Another computer accepted another key for them: this one asks the server, and a change
        // of their key it names waits for the person here (observe), the key its code is for.
        taken = mine;
        if (offered.seenAt > mine.seenAt) refresh.push(id);
      }
      // Once someone set up, that is for good.
      if (taken && mine?.setUp && !taken.setUp) taken = mine;
      if (!taken) continue;
      // The keys this computer counts for them: on first meeting them, the ones it then has.
      if (!own(local.contactKeys, id)) this.countHere(id, await this.idsOf(mine ?? taken));
      // The keys of theirs that opened messages here stay, whichever entry is taken.
      const opened = [...new Set([...(mine?.opened ?? []), ...(taken.opened ?? [])])].slice(-MAX_OPENED);
      setOwn(contacts, id, await this.countedOnly(id, opened.length ? { ...taken, opened } : taken));
    }
    for (const id of refresh) await this.their(id, true).catch(() => null);
    if (tampered) this.raise("tampered");
    return { ...ring, devices, removedDevices: [...removed], contacts };
  }

  /** The server's keys for someone (its current one, and every id it lists), fetched once per use. */
  private serverListing(): (userId: string) => Promise<{ current: string | null; ids: Set<string> } | null> {
    const fetched = new Map<string, Promise<{ current: string | null; ids: Set<string> } | null>>();
    return (userId) => {
      let listing = fetched.get(userId);
      if (!listing) {
        listing = this.api.getPublicKeys(userId).then(async (history) => {
          const ids = new Set<string>();
          for (const k of history.keys) {
            const id = await wireKeyId(k.publicKey);
            if (id) ids.add(id);
          }
          const current = history.current ? await wireKeyId(history.current) : null;
          if (current) ids.add(current);
          return { current, ids };
        }, () => null);
        fetched.set(userId, listing);
      }
      return listing;
    };
  }

  /** Whether `c`, an entry for `contactId`, is signed by a computer of the account this one knows and that wasn't removed. */
  private async vouched(contactId: string, c: ContactKey, removed: Set<string>): Promise<boolean> {
    if (!c.by || !c.sig || removed.has(c.by)) return false;
    const key = own(this.knownHere(), c.by)?.signingKey;
    return !!key && (await verify(key, c.sig, contactStatement(this.userId, contactId, c)));
  }

  /** Whether another computer's entry for `contactId` may be taken here: vouched for, and naming a key the server lists for them. */
  private async takeable(
    contactId: string,
    c: ContactKey,
    removed: Set<string>,
    listed: ReturnType<DMKeyAccount["serverListing"]>,
  ): Promise<boolean> {
    if (!(await this.vouched(contactId, c, removed))) return false;
    return !!(await listed(contactId))?.ids.has(c.keyId);
  }

  /** `c`, which a removed computer kept, as this computer's own if the server still names its key as theirs. */
  private async ownIfCurrent(
    contactId: string,
    c: ContactKey,
    listed: ReturnType<DMKeyAccount["serverListing"]>,
  ): Promise<ContactKey | undefined> {
    return (await listed(contactId))?.current === c.keyId ? this.signedContact(contactId, c) : undefined;
  }

  /**
   * `ring` without what computer `deviceId` kept for people, as it is removed: each such entry
   * becomes this computer's own where it holds that key for them itself (it took it, when the
   * server listed it) or the server still names that key as theirs, else goes (a computer joining
   * after takes nobody's word from a removed one).
   */
  private async takeOverEntries(ring: Ring, deviceId: string): Promise<Ring> {
    const listed = this.serverListing();
    const held = this.contacts();
    const contacts: Record<string, ContactKey> = {};
    for (const [id, c] of Object.entries(ring.contacts)) {
      // One that doesn't name its own key is nobody's view of them: it goes, and the person is told.
      if (!(await namesItsKey(c))) {
        this.raise("tampered");
        continue;
      }
      const kept = c.by !== deviceId ? c : own(held, id)?.keyId === c.keyId ? await this.signedContact(id, c) : await this.ownIfCurrent(id, c, listed);
      if (kept) setOwn(contacts, id, kept);
    }
    return { ...ring, contacts };
  }

  /** `c` as this computer's view of `contactId`, signed by it. */
  private async signedContact(contactId: string, c: ContactKey): Promise<ContactKey> {
    const local = this.state;
    const entry: ContactKey = { ...c, by: local.deviceId };
    delete entry.sig;
    return { ...entry, sig: await sign(local.signingKey.privateKey, contactStatement(this.userId, contactId, entry)) };
  }

  /** Ids of a contact's keys: the accepted one, the ones seen, and the ones that opened messages. */
  private async idsOf(contact: ContactKey): Promise<string[]> {
    const ids = [contact.keyId, ...(contact.seen ?? [])];
    for (const wire of contact.opened ?? []) {
      const id = await wireKeyId(wire);
      if (id) ids.push(id);
    }
    return [...new Set(ids)];
  }

  /** From now on, these keys of theirs count here (local.contactKeys). */
  private countHere(userId: string, ids: string[]): void {
    const local = this.state;
    const counted = (local.contactKeys ??= {});
    setOwn(counted, userId, [...new Set([...(own(counted, userId) ?? []), ...ids])].slice(-MAX_COUNTED));
  }

  /** The ids of their keys that count here: the ones this computer took for them, and the one accepted. */
  private counted(userId: string, contact: ContactKey | undefined): Set<string> | null {
    if (!contact) return null;
    const counted = own(this.local?.contactKeys, userId);
    return counted ? new Set([...counted, contact.keyId]) : trustedIds(contact);
  }

  /** `contact` with only the keys that count here in its lists. */
  private async countedOnly(userId: string, contact: ContactKey): Promise<ContactKey> {
    const counted = this.counted(userId, contact)!;
    const opened: string[] = [];
    for (const wire of contact.opened ?? []) {
      const id = await wireKeyId(wire);
      if (id && counted.has(id)) opened.push(wire);
    }
    return {
      ...contact,
      ...(contact.seen && { seen: contact.seen.filter((id) => counted.has(id)) }),
      ...(contact.opened && { opened }),
    };
  }

  /** The person saw which computers joined. */
  dismissJoined(): void {
    this.joined = [];
    if (this.local) {
      this.local.announced = [];
      void this.save().catch(() => {});
    }
    this.changed();
  }

  /** The person saw which computers joined while the one they removed was in. */
  dismissJoinedWhile(): void {
    this.joinedWhile = null;
    if (this.local) {
      this.local.joinedWhile = null;
      void this.save().catch(() => {});
    }
    this.changed();
  }

  /**
   * Writes the next backup version on the newest one this computer trusts. `build` gets that (and
   * the latest version as this attempt fetched it) and returns the ring to store with its backup
   * key and sealed key: the same backup key for an ordinary write (the one that opened that
   * version), a new one for a rotation. It writes over newer versions it can't trust, unless some
   * between are gone. A 409 runs it again.
   */
  private async write(
    build: (base: Trusted, latest: KeyBackup) => Promise<Written>,
    options: { grant?: string; removeDevices?: string[]; skipIfSame?: boolean } = {},
  ): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const latest = (await this.api.getKeyBackup()).backup;
      const from = await this.trustedVersion();
      // No backup at all on the server: it went back to before the account set up.
      if (!latest && from) throw new ServerBehind();
      if (!latest || !from) throw new DMKeysLocked();
      // Off its line of versions: the server went back (put this computer's version back first),
      // or the account moved on under a key this computer never held (its recovery key brings it in).
      this.sealedHere = !!own(latest.deviceKeys, this.state.deviceId);
      if (await this.diverged(latest, from)) {
        throw (await this.goneBack(from.ring, await wireKeyId(latest.publicKey))) ? new ServerBehind() : new BackupUntrusted();
      }
      const start = await this.walkFrom(latest, from);
      const caught = await this.catchUp(latest, start, true);
      if (caught.state === "excluded") {
        this.keysReplaced(caught.replaced);
        throw new DMKeysLocked();
      }
      this.noteWalk(caught);
      if (caught.state === "gap") throw new BackupUntrusted();
      // Writing over a version it can't check (whichever write found it): the person is told.
      if (caught.state === "untrusted") this.raise("untrusted-backup");
      const adopted = caught.trusted.version > start.version ? await this.adoptVersion(caught.trusted) : caught.trusted;
      // A computer this one removed is sealed again (a lost removal): only its removal is written.
      if (!options.removeDevices?.length && this.lostRemovals(latest, adopted.ring).length) {
        await this.noteLostRemoval(latest, adopted, caught.state === "current");
        throw new RemovalLost();
      }
      const base = await this.checkRing(adopted.ring);
      const next = await build({ ...caught.trusted, ring: base }, latest);
      // How this computer keeps people's keys differently from the version (a change not accepted
      // here, keys it doesn't count) isn't news by itself: written alone, it would undo what another
      // computer wrote, which would write it back. What it learned that no version holds yet is.
      const quiet = { ...base.contacts };
      for (const id of Object.keys(this.state.contacts)) {
        const theirs = own(caught.trusted.ring.contacts, id);
        if (theirs) setOwn(quiet, id, theirs);
        else delete quiet[id];
      }
      // But a version whose entry for someone isn't the key kept here and is older (stale, or
      // planted by a stolen computer and dated back) is written over: a computer joining from it
      // would take that entry as it is. (The version as the server holds it: taken, it is kept here
      // as this computer keeps people's keys.)
      const served = caught.state === "current" ? await this.openWith(latest, caught.trusted.backupKey) : null;
      // So is one that leaves out someone this computer keeps (one that couldn't take the entry).
      const stale = !!served && Object.entries(base.contacts).some(([id, kept]) => {
        const theirs = own(served.contacts, id);
        return theirs ? theirs.keyId !== kept.keyId && theirs.seenAt < kept.seenAt : !own(this.state.contacts, id);
      });
      // And so is one without an account key this computer holds (a stolen computer's write that
      // dropped it): a computer joining from it, or this one reinstalled, would lose what that key
      // opens. (This computer kept it: what it compares with below is its own ring.)
      const servedKeys = served ? new Set(await Promise.all(served.keys.map((k) => storedKeyId(k)))) : null;
      const dropped = !!servedKeys && (await Promise.all(next.ring.keys.map((k) => storedKeyId(k)))).some((id) => !servedKeys.has(id));
      // And so is one with an entry for someone that doesn't name its own key (namesItsKey).
      const planted = !!served && (await withoutPlanted(served.contacts))[1];
      // A version tampered with is written over all the same, so the server holds the account's
      // own ring again (a computer joining from it would take it as it is).
      const sealedHere = !!own(latest.deviceKeys, this.state.deviceId);
      if (options.skipIfSame && caught.state === "current" && !caught.tampered && !stale && !dropped && !planted && sealedHere && sameRing(next.ring, { ...caught.trusted.ring, contacts: quiet })) {
        await this.useRing(this.withPending(base), "ready");
        return;
      }
      // A version seals the backup key only for computers the latest seals and the one writing it
      // (the server's rule): a computer this one knows that the server's copy doesn't seal (its
      // joining lost by a restore) stays listed, so nobody takes it for dropped, but isn't sealed
      // for, or the write would be refused, a removal too. Holding the backup key, it writes itself
      // back in (startNow); with a new one, its recovery key brings it in.
      const sealFor = (d: RingDevice) => !!own(latest.deviceKeys, d.id);
      // It shows the write key of the newest version it trusts: the latest's, if that is the one,
      // or of the same backup key (a version a holder of it wrote that this computer can't check).
      if (await this.put(latest.version, next, { ...options, replacing: caught.trusted.backupKey, sealFor })) return;
    }
    throw new Error("Your key backup kept changing. Try again.");
  }

  /** Like write(), for a ring that replaces whatever the latest version holds (setting up, starting over). */
  private async writeOver(
    build: (latest: KeyBackup | null) => Promise<Written>,
    options: { grant?: string; signOutOthers?: boolean } = {},
  ): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const latest = (await this.api.getKeyBackup()).backup;
      if (await this.put(latest?.version ?? 0, await build(latest), options)) return;
    }
    throw new Error("Your key backup kept changing. Try again.");
  }

  /** Signs and sends one version; false when another was written first (409). */
  private async put(
    expected: number,
    next: Written,
    options: {
      grant?: string; removeDevices?: string[]; signOutOthers?: boolean; replacing?: Uint8Array<ArrayBuffer>;
      /** The listed computers the backup key is sealed for (all of them unless given). */
      sealFor?: (d: RingDevice) => boolean;
    },
  ): Promise<boolean> {
    const local = this.state;
    await this.claimedNow();
    // No entry that doesn't name its own key is written, whatever built the ring (one merged in
    // from a version it opened, say): a computer joining from the version would find it there.
    const [contacts, planted] = await withoutPlanted(next.ring.contacts);
    if (planted) {
      next = { ...next, ring: { ...next.ring, contacts } };
      this.raise("tampered");
    }
    const version = expected + 1;
    const current = await this.findKey(next.ring, next.ring.current);
    const deviceKeys: Record<string, string> = {};
    for (const device of next.ring.devices) {
      if (options.sealFor && device.id !== local.deviceId && !options.sealFor(device)) continue;
      setOwn(deviceKeys, device.id, await sealForDevice(next.backupKey, device, this.userId, version));
    }
    const content = {
      publicKey: toWireKey(current.publicKey),
      sealedKey: next.sealedKey,
      deviceKeys,
      data: await sealRing(next.ring, next.backupKey, version),
    };
    const signature = await signVersion({ userId: this.userId, version, writer: local.deviceId, ...content }, local.signingKey.privateKey);
    const write: KeyBackupWrite = {
      expectedVersion: expected,
      ...content,
      pastPublicKeys: next.ring.keys.filter((k) => k !== current).map((k) => toWireKey(k.publicKey)),
      writer: local.deviceId,
      signature,
      ...(options.removeDevices?.length && { removeDevices: options.removeDevices }),
      ...(options.signOutOthers && { signOutOthers: true }),
      ...(await writeFields(next.backupKey, options.replacing ?? null, this.userId)),
    };
    let createdAt: string | undefined;
    try {
      createdAt = (await this.api.putKeyBackup(write, options.grant)).createdAt;
    } catch (e) {
      if (statusOf(e) === 409) return false;
      if (wantsApproval(e)) throw new ApprovalNeeded();
      // The answer may be what got lost: the version may be there all the same.
      const landed = await this.api.getKeyBackup().then(({ backup }) => (backup?.version === version && backup.data === write.data ? backup : null), () => null);
      if (!landed) throw e;
      createdAt = landed.createdAt;
    }
    this.writtenAt = createdAt ?? null;
    // A new account key (a removal, starting over) replaces the one this computer had.
    const before = local.ring?.current;
    if (before && before !== next.ring.current) this.keysReplaced({ [before]: createdAt ?? nowIso() });
    const adopted = await this.adoptVersion({ ...next, version, data: write.data, createdAt });
    this.serverCurrent = next.ring.current;
    this.sealedHere = !!own(deviceKeys, local.deviceId);
    await this.useRing(this.withPending(adopted.ring), "ready");
    return true;
  }

  /** Writes what this computer has that the ring lacks. */
  private sync(): Promise<void> {
    return this.serial(async () => {
      if (this.mode !== "ready" || !this.local?.backupKey) return;
      await this.write(async (base) => ({ ...base, ring: await this.withThisDevice(await this.mergeLocal(base.ring)) }), { skipIfSame: true });
    });
  }

  // ---- Setting up, unlocking, starting over ----

  /** Sets the account up from this computer once the person has saved `digits` (backup version 1). */
  /**
   * The account key setting up will use, chosen now (and kept for setUp): the key this computer
   * already uses if the account has used it, so nothing changes for anyone; else a new one. Its
   * id, for the approval, which allows no other key.
   */
  async prepareSetup(): Promise<string> {
    if (!this.pendingKey) {
      const install = this.state.installKey;
      if (this.mode !== "unset" || !install) throw new Error("This account is already set up");
      const installId = await storedKeyId(install);
      const history = await this.api.getPublicKeys(this.userId);
      const used = await Promise.all(history.keys.map((k) => parseWireKey(k.publicKey)).map((jwk) => (jwk ? keyId(jwk).catch(() => null) : null)));
      this.pendingKey = used.includes(installId) ? install : await newStoredKey();
    }
    return storedKeyId(this.pendingKey);
  }

  setUp(vaultKey: string, grant?: string): Promise<void> {
    return this.serial(async () => {
      if (this.mode !== "unset" || !this.state.installKey) throw new Error("This account is already set up");
      await this.prepareSetup();
      const account = this.pendingKey!;
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
      try {
        await this.writeOver(async (latest) => {
          if (latest) throw new AlreadySetUp();
          const ring = await this.mergeLocal(emptyRing(this.userId, account, await storedKeyId(account)), []);
          return { ring: await this.withThisDevice(ring), backupKey, sealedKey };
        }, { grant });
        this.pendingKey = null;
      } catch (e) {
        if (e instanceof AlreadySetUp) await this.startNow();
        throw e;
      }
      this.touch();
    });
  }

  /**
   * Unlocks this computer with the account's vault key (opened with the password) and adds it to
   * the account: from the newest version the key opens, if nothing an account's computer wrote
   * since replaced it.
   */
  unlock(vaultKey: string): Promise<UnlockResult> {
    return this.serial(() => this.unlockWith(vaultKey));
  }

  /**
   * Unlocks as unlock() does where that answers `stale`: joins the line the vault key opens by a
   * rotation, a new account key, backup key and vault key (the prepared ones, prepareKeyChange),
   * approved by `grant`, so nothing is ever sealed with the key it was handed. The vault key the new
   * backup key is sealed with, which the app puts in the vault (src/stores/crypto.ts changeKeys);
   * null where it joined without the rotation (see below), and the vault keeps the key it has.
   */
  rejoin(vaultKey: string, grant: string): Promise<string | null> {
    return this.serial(async () => {
      // Another computer wrote first (409): all again, from the new latest, as write() does. The
      // server refuses on the version before it takes the grant, so the grant still holds.
      let result: Unlocked | null = null;
      for (let attempt = 0; attempt < WRITE_ATTEMPTS && !result; attempt++) {
        result = await this.unlockWith(vaultKey, grant).catch((e: unknown) => {
          if (e instanceof RejoinRaced && attempt < WRITE_ATTEMPTS - 1) return null;
          throw e;
        });
      }
      if (!result?.ok) throw new Error("This computer couldn't bring its keys into your account's backup. Try again.");
      // The write that came first put the latest back on this computer's own line (its own version,
      // put back): it joined as unlock() does, sealing nothing with the prepared vault key, which
      // must not go in the vault then (the vault would open nothing, and new computers couldn't
      // join). The prepared keys stay for the next change.
      if (!("rotated" in result)) return null;
      const vault = this.pendingVault;
      if (!vault) throw new Error("Something went wrong. Try again.");
      this.pendingKey = null;
      this.pendingVault = null;
      return vault;
    });
  }

  /**
   * Whether joining `latest` with `vaultKey` would seal this computer's keys on a line it can't
   * vouch for: the server's latest is off the line of versions it trusts (diverged: older by
   * number, or another line under its number), or `vaultKey` opens a seal it saw the account move
   * on from (local.retiredSeals). A computer that trusts no version yet (new, or its data cleared)
   * vouches for nothing, and joins as it finds the account.
   */
  private async offOwnLine(latest: KeyBackup, vaultKey: string): Promise<boolean> {
    const local = this.state;
    for (const seal of local.retiredSeals ?? []) {
      if (isVaultSeal(seal) && (await openBackupKey(seal, vaultKey, this.userId).then(() => true, () => false))) return true;
    }
    if (!local.ring || !local.backupKey || !local.version) return false;
    const mine = await this.trustedVersion();
    return !!mine && (await this.diverged(latest, mine));
  }

  private async unlockWith(vaultKey: string, rotating?: string): Promise<Unlocked> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(vaultKey)) return { ok: false, reason: "format" };
    const latest = (await this.api.getKeyBackup()).backup;
    if (!latest) return { ok: false, reason: "mismatch" };
    const { versions } = await this.api.listKeyBackups();
    for (const v of versions) {
      let backupKey: Uint8Array<ArrayBuffer>;
      try {
        backupKey = await openBackupKey(v.sealedKey, vaultKey, this.userId);
      } catch {
        continue;
      }
      const backup = v.version === latest.version ? latest : await this.fetchVersion(v.version);
      const ring = backup && (await this.openWith(backup, backupKey));
      // One that leaves out a computer it seals for was tampered with: it is walked to from an
      // older one the key opens, which brings that computer along.
      if (!backup || !ring || !listsItsSeals(ring, backup)) continue;
      const caught = await this.catchUp(latest, { ring, backupKey, sealedKey: backup.sealedKey, version: v.version, data: backup.data, createdAt: backup.createdAt }, false, backup);
      // Replaced by a computer of the account, or the key changed in ways this can't check: an
      // older vault (one a reset by email replaced). And never back to an account key this computer
      // saw replaced (a removal, starting over): that is a server gone back, which Put mine back
      // mends, not the password.
      const current = await this.findKey(caught.trusted.ring, caught.trusted.ring.current);
      const replacedAt = own(this.local?.replacedKeys, caught.trusted.ring.current);
      if (caught.state === "excluded" || caught.state === "gap" || toWireKey(current.publicKey) !== latest.publicKey || replacedAt) {
        return { ok: false, reason: "older", replacedAt: caught.replacedAt ?? replacedAt };
      }
      // A line this computer can't vouch for, with a vault key that may be one the account moved
      // on from (review 8, R8-1; review 9, R9-1): nothing is sealed with it. Joined by a rotation only.
      // Unless it seals again a computer this one removed: joining refuses then (RemovalLost), and
      // nothing is written but that removal again, under new keys.
      if ((await this.offOwnLine(latest, vaultKey)) && this.lostRemovals(latest, caught.trusted.ring).length === 0) {
        if (!rotating) return { ok: false, reason: "stale" };
        await this.joinRotating(caught, rotating);
        return { ok: true, rotated: true };
      }
      await this.joinFrom(caught);
      return { ok: true };
    }
    return { ok: false, reason: "mismatch" };
  }

  /**
   * Joins `caught`'s line in one approved rotation: its ring with this computer's keys, people's
   * keys and itself in it, under a new account key and a new backup key sealed with a new vault key
   * (the prepared ones), for the computers the latest seals and this one. Nothing is taken as this
   * computer's version until the server takes it (put adopts it), so a failed write leaves no
   * version sealed with the handed vault key trusted here. The line's keys this computer didn't hold
   * (its account key among them) are replaced, here, as of the rotation.
   */
  private async joinRotating(caught: CaughtUp, grant: string): Promise<void> {
    const local = this.state;
    const trusted = caught.trusted;
    // The rotation seals for every computer the latest seals: never for one this computer removed.
    if (this.lostRemovals(caught.latest, trusted.ring).length) throw new RemovalLost();
    if (trusted.ring.removedDevices.includes(local.deviceId)) await this.comeBackAsNew();
    this.noteWalk(caught);
    const held = await this.heldKeyIds({ ...trusted.ring, keys: [] });
    const entering: string[] = [];
    for (const key of trusted.ring.keys) {
      const id = await storedKeyId(key);
      if (!held.has(id)) entering.push(id);
    }
    const account = this.pendingKey ?? (await newStoredKey());
    this.pendingKey = account;
    const vaultKey = (this.pendingVault ??= newVaultKey());
    const backupKey = randomBytes(32);
    const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
    this.firstLook = caught.firstLook;
    let base: Ring;
    try {
      base = await this.checkRing(trusted.ring);
    } finally {
      this.firstLook = false;
    }
    const merged = await addKeys(await this.mergeLocal(base, [this.ring, local.ring, trusted.ring]), [account]);
    const ring = await this.withThisDevice({ ...merged, current: await storedKeyId(account) });
    const latest = caught.latest;
    const written = await this.put(latest.version, { ring, backupKey, sealedKey }, {
      grant, replacing: trusted.backupKey, sealFor: (d) => !!own(latest.deviceKeys, d.id),
    });
    if (!written) throw new RejoinRaced();
    const at = this.writtenAt ?? nowIso();
    this.keysReplaced(Object.fromEntries(entering.map((id) => [id, at])));
    await this.save();
    this.touch();
  }

  /**
   * Joins the account from a version it trusts (by the recovery key or linking): it writes itself
   * in. A computer already in the account that can't write (a newer version it can't trust holds
   * the backup off: its alert says so) goes on with the keys it has, and tries again on its next
   * start.
   */
  private async joinFrom(caught: CaughtUp): Promise<void> {
    const local = this.state;
    const trusted = caught.trusted;
    // A removed computer comes back as a new one.
    if (trusted.ring.removedDevices.includes(local.deviceId)) await this.comeBackAsNew();
    const inAccount = trusted.ring.devices.some((d) => d.id === local.deviceId);
    this.noteWalk(caught);
    // On its first look at the account, what this computer saw of people before (from the server
    // alone, while it was locked) gives way to what the account keeps for them, where a computer
    // of the account vouches for it (checkRing, which takes the account's computers in first).
    // Saved with this computer's own keys in it (adoptVersion): a write that fails next costs none.
    this.firstLook = caught.firstLook;
    let adopted: Trusted;
    try {
      adopted = await this.adoptVersion(trusted);
    } finally {
      this.firstLook = false;
    }
    try {
      await this.write(async (base) => ({ ...base, ring: await this.withThisDevice(await this.mergeLocal(base.ring)) }));
    } catch (e) {
      if (!inAccount) throw e;
      await this.useRing(this.withPending(adopted.ring), "ready");
    }
    this.touch();
  }

  /**
   * Makes the new account key and the new vault key the next start over or removal will use
   * (once; again after they are used), and gives the key's id: the approval names it, and allows
   * no other key. The app puts the vault key in the account's vault (preparedVaultKey) before it
   * makes the change.
   */
  async prepareKeyChange(): Promise<string> {
    // Two at once keep the first: the key an approval names is the one the change uses.
    if (!this.pendingKey) {
      const made = await newStoredKey();
      this.pendingKey ??= made;
    }
    this.pendingVault ??= newVaultKey();
    return storedKeyId(this.pendingKey);
  }

  /** The new vault key the prepared key change seals with (prepareKeyChange), or null. */
  get preparedVaultKey(): string | null {
    return this.pendingVault;
  }

  /**
   * Whether the server's latest version is sealed with `vaultKey`. A version older than the one
   * this computer trusts, answered as the latest, isn't the latest: no. (Only a check: anchor
   * decides again, on its own fetch, before it seals anything.)
   */
  async sealedWith(vaultKey: string): Promise<boolean> {
    const latest = (await this.api.getKeyBackup()).backup;
    if (!latest || latest.version < (this.local?.version ?? 0)) return false;
    return openBackupKey(latest.sealedKey, vaultKey, this.userId).then(() => true, () => false);
  }

  /**
   * Whether `vaultKey` opens a seal this computer had or moved on from, or a version the server
   * still lists: an old vault, unless it seals the latest. (A computer that never saw the old one
   * and whose server hides it can't tell; anchor seals with a vault key that doesn't open the
   * latest version only to move an account off its recovery key, which no vault sealed before.)
   */
  private async oldVault(vaultKey: string): Promise<boolean> {
    const local = this.local;
    const opens = (seal: string | null | undefined) =>
      !!seal && isVaultSeal(seal) && openBackupKey(seal, vaultKey, this.userId).then(() => true, () => false);
    for (const seal of [local?.sealedKey, ...(local?.retiredSeals ?? [])]) if (await opens(seal)) return true;
    const { versions } = await this.api.listKeyBackups().catch(() => ({ versions: [] as { sealedKey: string }[] }));
    for (const v of versions) if (await opens(v.sealedKey)) return true;
    return false;
  }

  /**
   * A new account key, backup key and vault key (the prepared ones), every computer kept: after a
   * password changed or reset, so whoever had the old password, or a copy of the account's keys
   * made with it, reads nothing sent from now on. Needs an approval for the new key, as any key
   * change. The vault key the new backup key is sealed with.
   */
  rotateKey(grant?: string): Promise<string> {
    return this.serial(async () => {
      const account = this.pendingKey ?? (await newStoredKey());
      const vaultKey = (this.pendingVault ??= newVaultKey());
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
      await this.write(async (base) => {
        const ring = await addKeys(await this.mergeLocal(base.ring), [account]);
        return { ring: { ...ring, current: await storedKeyId(account) }, backupKey, sealedKey };
      }, { grant });
      this.pendingKey = null;
      this.pendingVault = null;
      return vaultKey;
    });
  }

  /**
   * Starts over, for a computer that can't open the account's keys (none of its computers has
   * them, or none is at hand): a new account key, backup key and vault key (the prepared ones),
   * and the server signs out every other session of the account (the lost computers', and old
   * apps'). Others keep reading earlier messages; their keys come back into the account when such
   * a computer, signed in again, is unlocked. The vault key the new backup key is sealed with.
   */
  startOver(grant?: string): Promise<string> {
    return this.serial(async () => {
      // A removed computer has its new id first (touch).
      await this.claimedNow();
      if (this.mode !== "locked" && !(await this.cantOpenServer())) throw new Error("Only a computer that can't open the backup starts over");
      const account = this.pendingKey ?? (await newStoredKey());
      const vaultKey = (this.pendingVault ??= newVaultKey());
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
      let replaced: string | null = null;
      await this.writeOver(async (latest) => {
        replaced = latest ? await wireKeyId(latest.publicKey) : null;
        const ring = await this.mergeLocal(emptyRing(this.userId, account, await storedKeyId(account)), [this.state.ring]);
        return { ring: await this.withThisDevice({ ...ring, devices: [], removedDevices: [...this.removedHere(), ...ring.removedDevices] }), backupKey, sealedKey };
      }, { grant, signOutOthers: true });
      // The key it started over from is replaced here too: a server restored to before this start
      // over names it again, and Put mine back (with a start-over approval) mends that. Replaced
      // when the server took the start over, by its clock, which dates messages too: one sealed
      // with that key since is a removed computer's, or the server's.
      if (replaced && replaced !== (await storedKeyId(account))) this.keysReplaced({ [replaced]: this.writtenAt ?? nowIso() });
      this.pendingKey = null;
      this.pendingVault = null;
      await this.save();
      this.touch();
      return vaultKey;
    });
  }

  /** Whether none of the backup keys this computer holds opens the server's latest version. */
  private async cantOpenServer(): Promise<boolean> {
    const latest = (await this.api.getKeyBackup()).backup;
    if (!latest) return false;
    const local = this.state;
    for (const key of [local.backupKey, ...(local.previousBackupKeys ?? [])]) {
      if (key && (await this.openWith(latest, fromBase64(key)))) return false;
    }
    return true;
  }

  /**
   * What putting this computer's version back on a server that has gone behind needs approved:
   * null when the server's account key is this computer's already (then it needs none). Else a
   * removal of a computer this computer's ring removed but the server's version still seals (its
   * removal was lost), or, with none, a start over: both put this computer's key back.
   */
  async restoreChange(): Promise<KeyChange | null> {
    const latest = (await this.api.getKeyBackup()).backup;
    const from = await this.trustedVersion();
    // A key a computer this one removed holds is never put back (restoreServer refuses): removing
    // that computer again puts this version back without it, under new keys (removeDevice).
    if (from && this.exposure(from.ring.current)) return null;
    // Back to before the account set up: putting it back sets it up again, to the same key.
    if (!latest && from) return { action: "setup", keyId: from.ring.current };
    if (!latest || !from || !(await this.diverged(latest, from))) return null;
    // A key this computer never held nor saw replaced: nothing to put back (restoreServer refuses).
    const serverKey = await wireKeyId(latest.publicKey);
    if (serverKey === from.ring.current || !(await this.goneBack(from.ring, serverKey))) return null;
    const removing = this.lostRemovals(latest, from.ring)[0];
    return removing ? { action: "remove", deviceId: removing, keyId: from.ring.current } : { action: "start-over", keyId: from.ring.current };
  }

  /** Takes in a computer outside a walk (Put mine back), and announces it, as a walk would. */
  private takeIn(d: RingDevice): void {
    const local = this.state;
    if (own(local.knownDevices, d.id)) return;
    local.knownDevices = { ...local.knownDevices, [d.id]: { publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: nowIso() } };
    if (d.id === local.deviceId) return;
    this.joined = [...this.joined, { id: d.id, name: d.name, platform: d.platform }];
    local.announced = this.joined;
    this.changed();
  }

  /** Computers `ring` removed that the server's `latest` version still seals for. */
  private lostRemovals(latest: KeyBackup, ring: Ring): string[] {
    return [...new Set([...ring.removedDevices, ...this.removedHere()])].filter((id) => !!own(latest.deviceKeys, id));
  }

  /**
   * Puts the version this computer trusts back on a server that has gone behind, as the next
   * version there: its ring, keys and backup key, sealed for the computers the server's version
   * seals that it has taken in. With `grant` (restoreChange's) when the account key differs: then
   * it removes again a computer whose removal was lost (signing it out), or starts over. Never an
   * account key a computer this one removed holds (RemovalLost): removing it again puts it back.
   */
  restoreServer(grant?: string): Promise<void> {
    return this.serial(async () => {
      await this.putBack(grant);
    });
  }

  /**
   * restoreServer's work. With `removal` (removeDevice, on a server gone back), the version goes
   * back without that computer, under the removal's new keys; it returns that computer's entry.
   */
  private async putBack(grant?: string, removal?: Removal): Promise<RingDevice | undefined> {
    const latest = (await this.api.getKeyBackup()).backup;
    const from = await this.trustedVersion();
    if (!from) throw new DMKeysLocked();
    const exposed = removal ? null : this.exposure(from.ring.current);
    if (exposed) {
      this.lostRemoval = exposed;
      this.alert = "removal-lost";
      this.changed();
      throw new RemovalLost();
    }
    if (!latest) {
      // A first version is a setup, approved as one: a removal waits for the version put back.
      if (removal) throw new ServerBehind();
      // The first version again: the ring as this computer trusts it, sealed for its computers.
      const ring = await this.withThisDevice(await this.mergeLocal(await this.checkRing(from.ring)));
      const written = await this.put(0, { ring, backupKey: from.backupKey, sealedKey: from.sealedKey }, { grant });
      if (!written) throw new Error("Your key backup changed meanwhile. Try again.");
      this.serverBehind = false;
      if (this.alert === "server-behind") this.alert = null;
      this.changed();
      return undefined;
    }
    if (!(await this.diverged(latest, from))) {
      // Back on this computer's line meanwhile (another computer put the same version back).
      if (removal) throw new Error("Your key backup changed meanwhile. Try again.");
      this.serverBehind = false;
      if (this.alert === "server-behind") this.alert = null;
      this.changed();
      return undefined;
    }
    const serverKey = await wireKeyId(latest.publicKey);
    if (!(await this.goneBack(from.ring, serverKey))) throw new CantPutBack();
    const sameKey = serverKey === from.ring.current;
    const removing = removal ? [removal.deviceId] : sameKey ? [] : this.lostRemovals(latest, from.ring).slice(0, 1);
    const base = await this.checkRing(from.ring);
    // Every computer it trusts stays listed (one the server's copy can't be sealed for, as one that
    // joined after the backup the server was restored from, writes itself back in, holding the
    // backup key); the backup key is sealed for the ones the server's copy seals, and itself.
    const listed = [...base.devices];
    const sealFor = (d: RingDevice) => !!own(latest.deviceKeys, d.id);
    // The server's copy may be sealed with a backup key this computer held before (a new
    // recovery key made since): it shows that one's write key, as the server wants.
    // Or with one made since, sealed for this computer by another (a new recovery key made on
    // the server's copy): it opens that with its device key.
    const local = this.state;
    const sealedHere = own(latest.deviceKeys, local.deviceId);
    const handed = sealedHere
      ? await openForDevice(sealedHere, local.deviceKey.privateKey, this.userId, local.deviceId, latest.version).catch(() => null)
      : null;
    let held: Uint8Array<ArrayBuffer> | null = null;
    let theirs: Ring | null = null;
    for (const key of [from.backupKey, ...[...(local.previousBackupKeys ?? [])].reverse().map((k) => fromBase64(k)), ...(handed ? [handed] : [])]) {
      theirs = await this.openWith(latest, key);
      if (theirs) {
        held = key;
        break;
      }
    }
    // None of them opens it: the server takes no ordinary write from this computer (an approved
    // key change needs no write key); its recovery key brings it in.
    if (!held && sameKey && !removal) throw new CantPutBack();
    // Computers that joined the server's copy (since it went back) by writing themselves in, as a
    // walk takes them in: putting this version back doesn't leave them out (the server wouldn't
    // take that without a removal), and the person is told they joined. Only when it keeps the
    // account key: a copy from before a key change (a removal) is one a removed computer is a
    // member of again, which can write itself in under a new id; an approved put-back leaves
    // whoever joined it out, and the person adds their own computers again.
    if (theirs && sameKey) {
      const wroteItselfIn = this.ownVersionFinder();
      const removed = this.removedHere();
      for (const d of theirs.devices) {
        if (!own(latest.deviceKeys, d.id) || listed.some((x) => x.id === d.id) || removed.has(d.id) || d.id === removal?.deviceId || !(await wroteItselfIn(d))) continue;
        listed.push(d);
        this.takeIn(d);
      }
    }
    // What the server's copy holds that this computer can open comes along (keys, people's keys,
    // re-shared keys; not its computers or removals): putting this version back loses none of it.
    // A key of the copy's this computer didn't hold comes in without sending, as on a walk: it was
    // replaced, here, no later than the copy's version (one a stolen computer wrote into the copy).
    if (theirs) {
      const heldIds = await this.heldKeyIds(from.ring);
      const sending = removal ? await storedKeyId(removal.account) : from.ring.current;
      const entered: Record<string, string> = {};
      for (const key of theirs.keys) {
        const id = await storedKeyId(key);
        if (!heldIds.has(id) && id !== sending) setOwn(entered, id, latest.createdAt);
      }
      this.keysReplaced(entered);
    }
    const ring = await this.withThisDevice(await this.mergeLocal({ ...base, devices: listed },
      [this.ring, this.local?.ring ?? null, theirs && { ...theirs, removedDevices: [] }]));
    // A removal: the computers that joined while that one was in are told from its entry.
    const entry = removal && [...(theirs?.devices ?? []), ...from.ring.devices, ...(this.local?.ring?.devices ?? [])].find((d) => d.id === removal.deviceId);
    const next: Written = removal
      ? { ring: await withoutDevice(await this.takeOverEntries(ring, removal.deviceId), removal.account, removal.deviceId), backupKey: removal.backupKey, sealedKey: removal.sealedKey }
      : { ring, backupKey: from.backupKey, sealedKey: from.sealedKey };
    const written = await this.put(latest.version, next, {
      grant, removeDevices: removing, signOutOthers: !sameKey && removing.length === 0, replacing: held ?? from.backupKey, sealFor,
    });
    if (!written) throw new Error("Your key backup changed meanwhile. Try again.");
    this.serverBehind = false;
    if (this.alert === "server-behind" || (removal && this.alert === "removal-lost")) this.alert = null;
    if (removal) this.lostRemoval = null;
    this.changed();
    return entry;
  }

  /**
   * Whether the version this computer trusts is sealed with a 0.7 recovery key rather than the
   * account's vault: the account moves to its password on this computer (anchor) once the person
   * enters it here.
   */
  get onRecoveryKey(): boolean {
    const sealedKey = this.local?.sealedKey;
    return this.mode === "ready" && !!sealedKey && !isVaultSeal(sealedKey);
  }

  /**
   * Brings this computer's keys under the vault key `vaultKey` (opened with the password), on a
   * computer that holds them. Whether it wrote. Each case is decided on the very version it acts
   * on, never on an earlier fetch a server could answer differently (review 9, R9-1):
   *
   * - The latest version opens with it, and is newer than any this computer took in (another
   *   computer started over or rotated, which a tampering alert here may have kept from showing as
   *   a version it couldn't trust): taken in with the key, as unlocking does, and this computer's
   *   keys go into it (unlockWith fetches it again and joins only a version `vaultKey` opens).
   *   Throws when that can't be done, so the person isn't told her keys moved.
   * - The account is still on its 0.7 recovery key: the keys move to `vaultKey`, under a new backup
   *   key, so the recovery key opens no later version. Only while the version the write builds on
   *   (its own fetch) is sealed with a recovery key, not with a vault.
   * - Otherwise nothing is sealed with it: a vault key that doesn't open the latest is an old vault
   *   served again, or one a change cut short left behind. Sealing the account's keys with it would
   *   hand them to whoever had it (a removed computer, an old password); the app makes a new
   *   account key and vault key instead (src/stores/crypto.ts finishKeys).
   */
  anchor(vaultKey: string): Promise<boolean> {
    return this.serial(async () => {
      if (this.mode !== "ready" || !this.state.backupKey) return false;
      const latest = (await this.api.getKeyBackup()).backup;
      if (latest && (await openBackupKey(latest.sealedKey, vaultKey, this.userId).then(() => true, () => false))) {
        if (latest.version <= this.state.version) return false;
        const joined = await this.unlockWith(vaultKey);
        if (!joined.ok && joined.reason === "stale") throw new RejoinNeeded();
        if (!joined.ok) throw new Error("This computer couldn't bring its keys into your account's newest backup.");
        return true;
      }
      if (!this.onRecoveryKey || !latest || isVaultSeal(latest.sealedKey)) return false;
      // A vault key that opens a version this computer had, but not the latest, is an old vault.
      if (await this.oldVault(vaultKey)) return false;
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
      try {
        await this.write(async (base, served) => {
          if (isVaultSeal(served.sealedKey)) throw new NotMoving();
          return { ring: await this.mergeLocal(base.ring), backupKey, sealedKey };
        });
      } catch (e) {
        if (e instanceof NotMoving) return false;
        throw e;
      }
      return true;
    });
  }

  /**
   * Removes a computer: a new account key, backup key and vault key (the prepared ones). The
   * removed computer, and anyone who had the old vault key, keeps what it could read but opens
   * nothing written after, and the server signs it out. The vault key the new backup key is
   * sealed with.
   */
  removeDevice(deviceId: string, grant?: string): Promise<string> {
    return this.serial(async () => {
      if (deviceId === this.state.deviceId) throw new Error("A computer can't remove itself");
      const account = this.pendingKey ?? (await newStoredKey());
      const vaultKey = (this.pendingVault ??= newVaultKey());
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, vaultKey, this.userId);
      let removed: RingDevice | undefined;
      try {
        await this.write(async (base) => {
          removed = base.ring.devices.find((d) => d.id === deviceId);
          const ring = await this.takeOverEntries(await this.mergeLocal(base.ring), deviceId);
          return { ring: await withoutDevice(ring, account, deviceId), backupKey, sealedKey };
        }, { grant, removeDevices: [deviceId] });
      } catch (e) {
        if (!(e instanceof ServerBehind)) throw e;
        // The server went back (a restore): this computer's version goes back on it without that
        // computer, under the new keys, in the one approved write.
        removed = await this.putBack(grant, { deviceId, account, backupKey, sealedKey });
      }
      this.pendingKey = null;
      this.pendingVault = null;
      if (removed) this.noteJoinedWhile(removed);
      return vaultKey;
    });
  }

  /**
   * After `removed` is removed: the computers still in the account that joined while it was in
   * (one a stolen computer linked, say), for the person to remove too. Joined after it, as this
   * computer took them in, or, taken in at once (on its first look), as their entries say.
   */
  private noteJoinedWhile(removed: RingDevice): void {
    const local = this.state;
    const known = local.knownDevices ?? {};
    const at = (d: RingDevice) => own(known, d.id)?.takenAt ?? "";
    const after = (d: RingDevice) => at(d) > at(removed) || (at(d) === at(removed) && d.addedAt > removed.addedAt);
    const devices = (this.ring?.devices ?? []).filter((d) => d.id !== local.deviceId && after(d)).map(({ id, name, platform }) => ({ id, name, platform }));
    this.joinedWhile = devices.length ? { removed: removed.name, devices } : null;
    local.joinedWhile = this.joinedWhile;
    void this.save().catch(() => {});
    this.changed();
  }

  /** A new backup version was written (dm_key_backup_changed). */
  backupChanged(version: number): Promise<void> {
    // An older number is news too while the server is off this computer's line (gone back):
    // another computer put its version back, or changed the account key since.
    if (this.local && this.mode === "ready" && version <= this.local.version && !this.serverBehind && this.alert !== "untrusted-backup") return Promise.resolve();
    return this.start();
  }

  /** The person saw the alert. */
  dismissAlert(): void {
    this.alert = null;
    if (this.local) {
      this.local.alert = null;
      void this.save().catch(() => {});
    }
    this.changed();
  }

  // ---- People's keys, safety codes and re-sharing ----

  /** The keys kept for people: the trusted ring's, this ring's, and what no version holds yet. */
  private contacts(): Record<string, ContactKey> {
    const local = this.local;
    return mergeContacts(mergeContacts(local?.ring?.contacts ?? {}, this.ring?.contacts ?? {}), local?.contacts ?? {});
  }

  /** The key kept for one person (contacts()), looked up as the record's own. */
  private contact(userId: string): ContactKey | undefined {
    return own(this.contacts(), userId);
  }

  /**
   * The key kept for `userId` (contact()), where it names its own key (namesItsKey). One that
   * doesn't, kept before this computer checked, is dropped (dropPlanted): null.
   */
  private async keptContact(userId: string): Promise<ContactKey | null | undefined> {
    const known = this.contact(userId);
    if (!known || (await namesItsKey(known))) return known;
    await this.dropPlanted(userId);
    this.raise("tampered");
    return null;
  }

  /**
   * Drops every entry this computer keeps for someone (`only`, or anyone) that doesn't name its own
   * key (namesItsKey), in its own record, the ring it trusts and the ring in use, and raises the
   * tamper alert if there was one. Whether there was.
   */
  private async dropPlanted(only?: string): Promise<boolean> {
    const entry = (id: string, c: ContactKey) => JSON.stringify([id, c.keyId, c.publicKey]);
    const planted = new Set<string>();
    for (const contacts of [this.local?.contacts, this.local?.ring?.contacts, this.ring?.contacts]) {
      for (const [id, c] of Object.entries(contacts ?? {})) if ((only === undefined || id === only) && !(await namesItsKey(c))) planted.add(entry(id, c));
    }
    // Taken out of the records as they are now (a start, or a key learned, may have changed them meanwhile).
    const local = this.local;
    if (planted.size === 0 || !local) return false;
    const sound = (contacts: Record<string, ContactKey>) => Object.fromEntries(Object.entries(contacts).filter(([id, c]) => !planted.has(entry(id, c))));
    local.contacts = sound(local.contacts);
    if (local.ring) local.ring = { ...local.ring, contacts: sound(local.ring.contacts) };
    if (this.ring) this.ring = { ...this.ring, contacts: sound(this.ring.contacts) };
    this.conversations.clear();
    this.raise("tampered");
    await this.save().catch(() => {});
    return true;
  }

  /** Checks a fetch of someone's keys against what is kept for them, in every mode. */
  private async observe(userId: string, info: Theirs): Promise<void> {
    if (!this.local || !info.current || userId === this.userId) return;
    const known = this.contact(userId);
    const counted = own(this.local.contactKeys, userId);
    const result = observeContact(known, {
      currentId: info.current.id, currentWire: info.current.wire, setUp: info.setUp, historyIds: info.keys.map((k) => k.id), at: after(known),
    }, counted && known ? [...new Set([...counted, known.keyId])] : undefined, own(this.local.movedOn, userId));
    const waiting = this.notices.get(userId);
    if (result.kind === "changed") {
      if (waiting?.kind !== "changed" || waiting.back || waiting.contact.keyId !== result.contact.keyId) {
        // What they move on from if this is accepted: a key shown here as theirs while a change
        // waited, and every other key their history lists now.
        const shown = waiting?.kind === "changed" ? [waiting.contact.keyId, ...(waiting.before ?? [])] : [];
        const before = [...new Set([...shown, ...info.keys.map((k) => k.id)])].filter((id) => id !== result.contact.keyId).slice(-MAX_MOVED_ON);
        this.notices.set(userId, { userId, kind: "changed", contact: result.contact, before });
        this.changed();
      }
      return;
    }
    // Back to the key accepted here: the warning stays, for that key, until the person looks.
    if (known && waiting?.kind === "changed" && !waiting.back) {
      this.notices.set(userId, { userId, kind: "changed", contact: known, back: true });
      this.changed();
    }
    if (result.kind === "pin") await this.remember(userId, result.contact);
  }

  /**
   * Keeps a key for someone. It is kept on this computer until a version holds it, so a write
   * already under way can't drop it, then synced.
   */
  private async remember(userId: string, contact: ContactKey, sync = true): Promise<void> {
    if (!this.local) return;
    // An entry that doesn't name its own key is never kept, nor signed (namesItsKey): what this
    // computer keeps for them that doesn't goes too, and the person is told.
    if (!(await namesItsKey(contact))) {
      await this.dropPlanted(userId);
      this.raise("tampered");
      return;
    }
    // Whatever is kept for them now, the keys of theirs that opened messages stay (an accepted key
    // change, or a notice made before a message opened, doesn't cost one).
    const opened = [...new Set([...(this.contact(userId)?.opened ?? []), ...(contact.opened ?? [])])].slice(-MAX_OPENED);
    if (opened.length) contact = { ...contact, opened };
    // It is this computer's view of them, signed: another computer takes it only from one it knows.
    contact = await this.signedContact(userId, contact);
    const ids = await this.idsOf(contact);
    // The record as it is now: a start may have loaded it again while this was signing.
    const local = this.local;
    if (!local) return;
    // What this computer keeps for them itself (from the server, or accepted here) counts here.
    this.countHere(userId, ids);
    local.contacts = { ...local.contacts, [userId]: contact };
    if (this.ring) this.ring = { ...this.ring, contacts: { ...this.ring.contacts, [userId]: contact } };
    await this.save();
    if (sync && this.mode === "ready") void this.sync().catch(() => {});
  }

  /**
   * Keeps `ids` as keys of theirs this computer saw them move on from (LocalAccount.movedOn), and
   * `current`, the one accepted here now, as not one of them.
   */
  private async noteMovedOn(userId: string, ids: string[], current: string): Promise<void> {
    const local = this.local;
    if (!local) return;
    const kept = own(local.movedOn, userId) ?? [];
    const next = [...new Set([...kept, ...ids])].filter((k) => k !== current).slice(-MAX_MOVED_ON);
    if (next.length === kept.length && next.every((k, i) => k === kept[i])) return;
    local.movedOn = { ...local.movedOn, [userId]: next };
    await this.save();
  }

  /** A message from them opened only with a key never seen for them. */
  private async flagUnknownKey(userId: string, keyIdUsed: string): Promise<void> {
    if (this.notices.has(userId)) return;
    const info = await this.their(userId).catch(() => null);
    const key = info?.keys.find((k) => k.id === keyIdUsed);
    if (!key) return;
    this.notices.set(userId, { userId, kind: "unknown-key", contact: { keyId: key.id, publicKey: key.wire, setUp: true, seenAt: nowIso() } });
    this.changed();
  }

  /**
   * The person here accepted a contact's key: `keyId`, the one they were shown. Without it, the
   * key whose safety code was last shown, or the notice's own when no code was. A change to any
   * other key keeps waiting. `verified` when the codes were compared and matched. Dismisses an
   * unknown-key notice. Whether anything was accepted.
   */
  async acknowledge(userId: string, keyId?: string, verified = false): Promise<boolean> {
    // Nobody accepts their own key: it is the ring's (notes to yourself have no contact key).
    if (userId === this.userId) return false;
    const notice = this.notices.get(userId);
    if (notice?.kind === "unknown-key") {
      this.notices.delete(userId);
      this.changed();
      return true;
    }
    const id = keyId ?? this.shown.get(userId) ?? notice?.contact.keyId;
    if (notice) {
      if (notice.contact.keyId !== id) return false;
      this.notices.delete(userId);
      const before = this.contact(userId);
      await this.remember(userId, { ...notice.contact, verified, seenAt: after(before) });
      await this.noteMovedOn(userId, [...(before ? [before.keyId] : []), ...(notice.before ?? [])], id);
      this.changed();
      return true;
    }
    const known = this.contact(userId);
    // No change waits, yet the code compared was for a key other than the one kept here: the one
    // the server names as theirs now, which this computer took for an older key of theirs (one a
    // server swapped in at first sight hid it, say). The codes matching is the person's word that
    // it is theirs: it is kept, verified, and sealed to from now on.
    if (verified && known && id && id !== known.keyId && id === this.shown.get(userId)) {
      const info = await this.their(userId).catch(() => null);
      if (info?.current?.id !== id) return false;
      const seen = [...new Set([...(known.seen ?? []), id])];
      await this.remember(userId, { ...known, keyId: id, publicKey: info.current.wire, setUp: known.setUp || info.setUp, seenAt: after(known), seen, verified: true });
      // Codes compared: it is theirs, whatever this computer took it for before.
      await this.noteMovedOn(userId, [], id);
      this.changed();
      return true;
    }
    if (!known || known.keyId !== id) return false;
    if (verified && !known.verified) await this.remember(userId, { ...known, verified: true, seenAt: after(known) });
    return true;
  }

  /** The conversation's safety code from both people's current keys, with the key it is for. */
  async safetyCodeFor(otherUserId: string): Promise<{ code: string; keyId: string; verified: boolean } | null> {
    // Notes to yourself: nobody to compare a code with.
    if (otherUserId === this.userId) return null;
    const info = await this.their(otherUserId);
    if (!this.sendKey || !info.current) return null;
    const code = await safetyCode(
      { userId: this.userId, key: await rawPublic(this.sendKey.publicKey) },
      { userId: otherUserId, key: await rawPublic(info.current.publicKey) },
    );
    this.shown.set(otherUserId, info.current.id);
    const known = this.contact(otherUserId);
    return { code, keyId: info.current.id, verified: !!known?.verified && known.keyId === info.current.id };
  }

  async safetyCode(otherUserId: string): Promise<string | null> {
    return (await this.safetyCodeFor(otherUserId))?.code ?? null;
  }

  /**
   * Shares with the other person, after their key changed, every conversation key this
   * computer can derive for their earlier keys, sealed under the conversation key with their key
   * accepted here (`keyId`, if given, must be that one): never one only the server vouches for.
   * Only on the person here's word, once they compared safety codes.
   */
  async reshare(dmChannelId: string, otherUserId: string, keyId?: string): Promise<number> {
    if (otherUserId === this.userId) throw new Error("There are no keys to share with yourself");
    // The accepted entry, if it names its own key: one that doesn't is dropped, and nothing is shared.
    const known = await this.keptContact(otherUserId);
    if (this.changeWaits(otherUserId, null)) throw new SendHeld();
    if (this.exposure(this.sendKey?.id)) throw new RemovalLost();
    if (!this.sealedHere) throw new NotSealed(this.serverBehind);
    // As for sending: the server's key being another is news only when the server isn't behind.
    if (this.serverCurrent && this.sendKey && this.sendKey.id !== this.serverCurrent && !this.serverBehind) throw new KeyOutOfDate();
    if (!this.sendKey || !known || (keyId !== undefined && known.keyId !== keyId)) throw new Error("Accept their new key first");
    const jwk = parseWireKey(known.publicKey);
    if (!jwk) throw new Error("No key to share with");
    const accepted: TheirKey = { id: known.keyId, publicKey: await importPublic(jwk) };
    const conv = await this.conversation(dmChannelId, otherUserId);
    const keys = await conv.earlierKeys(accepted.id);
    const cipher = await conv.pairKey(this.sendKey, accepted);
    const body = utf8(JSON.stringify({ keys: keys.slice(0, MAX_CONVERSATION_KEYS / 2).map((k) => toBase64(k)) }));
    await this.api.shareKeys(dmChannelId, await seal(cipher, body, aad(RESHARE, dmChannelId, this.userId, accepted.id)));
    return keys.length;
  }

  /**
   * Takes in conversation keys the other person re-shared: only lists of AES-256 keys, from keys
   * of theirs seen here, so many per share and per conversation. True when any were new.
   */
  receiveShares(dmChannelId: string, otherUserId: string): Promise<boolean> {
    // Notes to yourself open with the account's own keys only: nothing shared is taken.
    if (otherUserId === this.userId) return Promise.resolve(false);
    // One pass per conversation at a time; calls meanwhile share the one pass that follows it.
    const next = this.sharesNext.get(dmChannelId);
    if (next) return next;
    const running = this.sharesRunning.get(dmChannelId) ?? Promise.resolve(false);
    const run: Promise<boolean> = running
      .catch(() => false)
      .then(() => {
        if (this.sharesNext.get(dmChannelId) === run) this.sharesNext.delete(dmChannelId);
        this.sharesRunning.set(dmChannelId, run);
        return this.receiveSharesNow(dmChannelId, otherUserId);
      })
      .finally(() => {
        if (this.sharesRunning.get(dmChannelId) === run) this.sharesRunning.delete(dmChannelId);
      });
    this.sharesNext.set(dmChannelId, run);
    return run;
  }

  /**
   * Opens the shares not yet tried, with the keys kept for the sender only (the one accepted for
   * them, and the ones that opened their messages; their whole history when set up): a share is
   * sealed with their current key, which is one of those, so no flood of keys costs more.
   */
  private async receiveSharesNow(dmChannelId: string, otherUserId: string): Promise<boolean> {
    const { items } = await this.api.getKeyShares(dmChannelId);
    const done = this.sharesDone.get(dmChannelId) ?? new Set<string>();
    this.sharesDone.set(dmChannelId, done);
    const fresh = items.filter((i) => i.senderId === otherUserId && !done.has(i.id)).slice(-MAX_SHARES);
    // One longer than any this app makes is passed over, untried.
    for (const item of fresh) if (item.data.length > MAX_SHARE_LEN) done.add(item.id);
    if (fresh.every((i) => done.has(i.id))) return false;
    await this.their(otherUserId, true);
    const conv = await this.conversation(dmChannelId, otherUserId);
    const theirs = await this.keptKeys(otherUserId);
    const have = new Set(own(this.conversationKeys(), dmChannelId) ?? []);
    const added: string[] = [];
    for (const item of fresh.filter((i) => !done.has(i.id))) {
      done.add(item.id);
      for (const mine of this.mine) {
        for (const their of theirs) {
          let plain: Uint8Array;
          try {
            plain = await open(await conv.pairKey(mine, their), item.data, aad(RESHARE, dmChannelId, otherUserId, mine.id));
          } catch {
            continue;
          }
          for (const key of sharedKeys(plain) ?? []) {
            if (!have.has(key) && have.size < MAX_CONVERSATION_KEYS) {
              have.add(key);
              added.push(key);
            }
          }
        }
      }
    }
    if (added.length === 0) return false;
    const local = this.state;
    local.conversationKeys = mergeConversationKeys(local.conversationKeys, { [dmChannelId]: added });
    if (this.ring) this.ring = { ...this.ring, conversationKeys: mergeConversationKeys(this.ring.conversationKeys, { [dmChannelId]: added }) };
    await this.save();
    if (this.mode === "ready") void this.sync().catch(() => {});
    this.conversations.delete(dmChannelId);
    this.changed();
    return true;
  }

  // ---- Computers ----

  /** The account's computers, from the ring, with when each last started. */
  async devices(): Promise<AccountDevice[]> {
    const ring = this.ring;
    if (!ring || this.mode !== "ready") return [];
    const seen = await this.api.listDevices().catch((): DeviceSeen[] => []);
    return ring.devices.map((d) => ({ ...d, lastSeen: seen.find((s) => s.id === d.id)?.lastSeen ?? null, current: d.id === this.local?.deviceId }));
  }
}
