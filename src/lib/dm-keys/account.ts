// One signed-in account's DM keys on this computer (docs/E2EE.md, "Direct messages").
//
// Modes:
// - legacy: the server predates key backups (404 on them): one key per install, uploaded on
//   every start, exactly as 0.6 did.
// - unset: the account has no key backup yet. This computer's own key (its 0.6 identity, or a
//   new one) is uploaded on start as before; reading tries every key.
// - ready: the account has a backup and this computer holds its ring.
// - locked: the account has a backup this computer can't open (a new computer, cleared data,
//   a removed computer). It reads what its own keys open and can't send until it is unlocked
//   with the recovery key or linked from another computer.
import { encrypt as sealMessage } from "@/lib/crypto.js";
import type { DMMessage } from "@/types/shared.js";
import type { DeviceSeen, KeyBackup, KeyBackupWrite, KeyShare, PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { Conversation, type MyKey, type TheirKey } from "./candidates.js";
import { safetyCode } from "./codes.js";
import {
  claimLegacyIdentity, loadAccount, newDevice, readLegacyIdentity, saveAccount, writeLegacyIdentity, type LocalAccount,
} from "./local.js";
import {
  aad, fromBase64, importAesKey, importPrivate, importPublic, keyId, open, parseWireKey, randomBytes, rawPublic, seal, toBase64,
  toWireKey, utf8,
} from "./primitives.js";
import { openBackupKey, parseRecoveryKey, RecoveryKeyMismatch, sealBackupKey } from "./recovery-key.js";
import {
  addKeys, emptyRing, mergeContacts, mergeConversationKeys, mergeRings, newStoredKey, nowIso, openForDevice, openRing,
  sealForDevice, sealRing, storedKeyId, type ContactKey, type Ring, type RingDevice, type StoredKey,
} from "./ring.js";

export type DMKeyMode = "starting" | "legacy" | "unset" | "ready" | "locked";

/** The server's DM key routes (src/lib/api/dmKeys.ts); tests pass a fake. */
export interface DMKeysApi {
  setPublicKey(publicKey: string): Promise<void>;
  getPublicKey(userId: string): Promise<{ publicKey: string | null }>;
  getPublicKeys(userId: string): Promise<PublicKeyHistory>;
  getKeyBackup(version?: number): Promise<{ backup: KeyBackup | null }>;
  listKeyBackups(): Promise<{ versions: { version: number; sealedKey: string; createdAt: string }[] }>;
  /** `grant`: a fresh Athion approval, which a version that changes the account's key needs. */
  putKeyBackup(write: KeyBackupWrite, grant?: string): Promise<{ version: number }>;
  touchDevice(deviceId: string): Promise<void>;
  listDevices(): Promise<DeviceSeen[]>;
  forgetDevice(deviceId: string): Promise<void>;
  shareKeys(dmChannelId: string, data: string): Promise<void>;
  getKeyShares(dmChannelId: string): Promise<{ items: KeyShare[] }>;
}

export interface DeviceInfo {
  name: string;
  platform: string;
  fingerprint: string | null;
}

/** A set-up contact's key changed since it was last accepted here. */
export interface KeyNotice {
  userId: string;
  contact: ContactKey;
}

export type UnlockResult = { ok: true } | { ok: false; reason: "format" | "mismatch" | "older"; replacedAt?: string };

export type AccountDevice = RingDevice & { lastSeen: string | null; current: boolean };

export const KEY_UNAVAILABLE = "[encrypted message - key unavailable]";
export const DECRYPTION_FAILED = "[encrypted message - decryption failed]";
/** Flux encrypted DMs from 11 February 2026; older ones were stored as base64 text, epoch 0. */
const PLAINTEXT_UNTIL = Date.parse("2026-02-12T00:00:00Z");
const RESHARE = "flux-dm-reshare-v1";
const WRITE_ATTEMPTS = 5;
/** How soon a message no key opens may fetch the sender's keys again. */
const REFETCH_AFTER_MS = 10_000;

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

interface Mine extends MyKey {
  stored: StoredKey;
  publicKey: CryptoKey;
}

type TheirCurrent = TheirKey & { wire: string };

interface Theirs {
  current: TheirCurrent | null;
  setUp: boolean;
  keys: TheirKey[];
  fetchedAt: number;
}

interface Written {
  ring: Ring;
  backupKey: Uint8Array;
  sealedKey: string;
}

const statusOf = (e: unknown) => (typeof e === "object" && e !== null ? (e as { status?: number }).status : undefined);
const wantsApproval = (e: unknown) =>
  statusOf(e) === 403 && (e as { body?: { reauth?: unknown } }).body?.reauth === true;

function decodeBase64Text(b64: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(b64));
  } catch {
    return "[unreadable message]";
  }
}

export class DMKeyAccount {
  mode: DMKeyMode = "starting";
  local: LocalAccount | null = null;
  ring: Ring | null = null;
  readonly notices = new Map<string, KeyNotice>();
  private mine: Mine[] = [];
  private sendKey: Mine | null = null;
  private readonly theirs = new Map<string, Promise<Theirs>>();
  private readonly refetching = new Map<string, Promise<Theirs>>();
  private readonly conversations = new Map<string, { userId: string; conv: Promise<Conversation> }>();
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
    const local = (this.local = await loadAccount(this.idb, this.userId));
    let backup: KeyBackup | null;
    try {
      backup = (await this.api.getKeyBackup()).backup;
    } catch (e) {
      if (statusOf(e) === 404) return this.startLegacy();
      // No answer: carry on with what this computer has until the next connection.
      if (local.ring && local.backupKey) return this.useRing(local.ring, "ready");
      if (local.installKey) return this.useKeys([local.installKey], local.installKey, "unset");
      return;
    }
    if (!backup) return this.startUnset();
    // This computer's 0.6 key goes into the account's ring: messages it sent or received were sealed with it.
    await this.claimInstallKey(false);
    if (backup.version < local.version && local.ring) {
      // Older than a version this computer has seen: not taken (it could undo a removal).
      return this.useRing(local.ring, "ready");
    }
    const opened = await this.openBackup(backup);
    if (!opened || opened.ring.removedDevices.includes(local.deviceId)) return this.lock();
    const previous = [this.ring, local.ring];
    local.backupKey = toBase64(opened.backupKey);
    const target = await this.withThisDevice(await this.mergeLocal(opened.ring, previous));
    if (JSON.stringify(target) === JSON.stringify(opened.ring)) {
      await this.adopt(opened.ring, backup.version);
    } else {
      // Bring in what only this computer has: its own key, keys and people seen while locked, itself.
      try {
        await this.write(async (base, latest) => ({
          ring: await this.withThisDevice(await this.mergeLocal(base, previous)), backupKey: opened.backupKey, sealedKey: latest.sealedKey,
        }));
      } catch {
        await this.adopt(target, backup.version);
      }
    }
    this.api.touchDevice(local.deviceId).catch(() => {});
  }

  private async adopt(ring: Ring, version: number) {
    const local = this.state;
    local.ring = ring;
    local.version = version;
    await this.save();
    await this.useRing(ring, "ready");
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
   * here took that first (one install key was everyone's in 0.6), else a new key when `make`.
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

  /** Opens a backup with this computer's backup key, else with its device key. */
  private async openBackup(backup: KeyBackup): Promise<{ ring: Ring; backupKey: Uint8Array<ArrayBuffer> } | null> {
    const local = this.state;
    const jwk = parseWireKey(backup.publicKey);
    if (!jwk) return null;
    const current = await keyId(jwk);
    const tries: (() => Promise<Uint8Array<ArrayBuffer>>)[] = [];
    const known = local.backupKey;
    if (known) tries.push(async () => fromBase64(known));
    const forDevice = backup.deviceKeys[local.deviceId];
    if (forDevice) tries.push(() => openForDevice(forDevice, local.deviceKey.privateKey, this.userId, local.deviceId, backup.version));
    for (const get of tries) {
      try {
        const backupKey = await get();
        return { ring: await openRing(backup.data, backupKey, this.userId, backup.version, current), backupKey };
      } catch {
        // Not this one.
      }
    }
    return null;
  }

  // ---- Keys in use ----

  private async useKeys(keys: StoredKey[], send: StoredKey | null, mode: DMKeyMode): Promise<void> {
    const seen = new Set<string>();
    const mine: Mine[] = [];
    // The send key first: it is the likeliest for recent messages.
    for (const stored of send ? [send, ...keys] : keys) {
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
    this.ring = ring;
    const install = this.local?.installKey;
    await this.useKeys([...ring.keys, ...(install ? [install] : [])], await this.findKey(ring, ring.current), mode);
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
      ? await this.api.getPublicKey(userId).then(({ publicKey }) => ({
        current: publicKey, setUp: false, keys: publicKey ? [{ publicKey, firstSeen: "", lastSeen: "" }] : [],
      }))
      : await this.api.getPublicKeys(userId);
    const keys: TheirCurrent[] = [];
    for (const wire of [history.current, ...history.keys.map((k) => k.publicKey)]) {
      const jwk = wire ? parseWireKey(wire) : null;
      if (!jwk || !wire) continue;
      const id = await keyId(jwk);
      if (!keys.some((k) => k.id === id)) keys.push({ id, wire, publicKey: await importPublic(jwk) });
    }
    const current = history.current ? keys.find((k) => k.wire === history.current) ?? null : null;
    const info = { current, setUp: history.setUp, keys, fetchedAt: Date.now() };
    await this.observe(userId, info);
    return info;
  }

  /** Their account key changed (dm_key_changed): fetch their keys again. */
  async theirKeyChanged(userId: string): Promise<void> {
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
    const raw = this.conversationKeys()[dmChannelId] ?? [];
    const direct = await Promise.all(raw.map((k) => importAesKey(fromBase64(k), true)));
    return new Conversation(dmChannelId, this.mine, info.keys, direct);
  }

  private conversationKeys(): Record<string, string[]> {
    return mergeConversationKeys(this.local?.conversationKeys ?? {}, this.ring?.conversationKeys ?? {});
  }

  // ---- Reading and sending ----

  /** A message's text, or a placeholder when no key opens it. */
  async decrypt(dmChannelId: string, otherUserId: string, message: Pick<DMMessage, "ciphertext" | "mlsEpoch" | "createdAt">): Promise<string> {
    if (message.mlsEpoch === 0 && Date.parse(message.createdAt) < PLAINTEXT_UNTIL) return decodeBase64Text(message.ciphertext);
    if (this.mine.length === 0) return KEY_UNAVAILABLE;
    const opened = await this.conversation(dmChannelId, otherUserId).then((c) => c.open(message.ciphertext), () => undefined);
    if (opened === undefined) return KEY_UNAVAILABLE;
    if (opened !== null) return opened;
    // Perhaps sent with a key of theirs this computer hasn't fetched (a 0.6 computer of theirs just started).
    const info = await this.their(otherUserId).catch(() => null);
    if (info && Date.now() - info.fetchedAt > REFETCH_AFTER_MS) {
      await this.refetch(otherUserId).catch(() => null);
      const again = await this.conversation(dmChannelId, otherUserId).then((c) => c.open(message.ciphertext), () => null);
      if (again !== null) return again;
    }
    return DECRYPTION_FAILED;
  }

  /** Encrypts with this account's current key and the other person's current key. */
  async encrypt(dmChannelId: string, otherUserId: string, text: string): Promise<string> {
    if (this.mode === "locked") throw new DMKeysLocked();
    const mine = this.sendKey;
    if (!mine) throw new Error("No DM key yet");
    const info = await this.their(otherUserId);
    if (!info.current) throw new Error("The other person has no DM key yet");
    const conv = await this.conversation(dmChannelId, otherUserId);
    return sealMessage(text, await conv.pairKey(mine, info.current));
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

  private async withThisDevice(ring: Ring): Promise<Ring> {
    const local = this.state;
    if (ring.devices.some((d) => d.id === local.deviceId)) return ring;
    const device: RingDevice = { id: local.deviceId, ...(await this.device()), publicKey: local.deviceKey.publicKey, addedAt: nowIso() };
    return { ...ring, devices: [...ring.devices, device] };
  }

  /**
   * Writes the next backup version. `build` gets the latest ring (opened) and backup and
   * returns the ring to store and its backup key. If another computer wrote first (409), it
   * runs again on the newer version.
   */
  private write(build: (base: Ring, latest: KeyBackup) => Promise<Written>, grant?: string): Promise<void> {
    return this.writeOver(async (latest) => {
      const opened = latest && (await this.openBackup(latest));
      if (!latest || !opened) throw new DMKeysLocked();
      return build(opened.ring, latest);
    }, grant);
  }

  /**
   * Like write(), for a ring that replaces whatever the latest version holds (setting up,
   * starting over). `grant` is the fresh approval a key change needs; ApprovalNeeded without.
   */
  private async writeOver(build: (latest: KeyBackup | null) => Promise<Written>, grant?: string): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const latest = (await this.api.getKeyBackup()).backup;
      const next = await build(latest);
      const version = (latest?.version ?? 0) + 1;
      const current = await this.findKey(next.ring, next.ring.current);
      const deviceKeys: Record<string, string> = {};
      for (const device of next.ring.devices) deviceKeys[device.id] = await sealForDevice(next.backupKey, device, this.userId, version);
      const write: KeyBackupWrite = {
        expectedVersion: latest?.version ?? 0,
        publicKey: toWireKey(current.publicKey),
        sealedKey: next.sealedKey,
        deviceKeys,
        data: await sealRing(next.ring, next.backupKey, version),
        pastPublicKeys: next.ring.keys.filter((k) => k !== current).map((k) => toWireKey(k.publicKey)),
      };
      try {
        await this.api.putKeyBackup(write, grant);
      } catch (e) {
        if (statusOf(e) === 409) continue;
        if (wantsApproval(e)) throw new ApprovalNeeded();
        throw e;
      }
      const local = this.state;
      local.backupKey = toBase64(next.backupKey);
      local.contacts = {};
      local.conversationKeys = {};
      await this.adopt(next.ring, version);
      return;
    }
    throw new Error("Your key backup kept changing. Try again.");
  }

  /** Writes what this computer has that the ring lacks. */
  private sync(): Promise<void> {
    return this.serial(async () => {
      if (this.mode !== "ready" || !this.local?.backupKey) return;
      const backupKey = fromBase64(this.local.backupKey);
      await this.write(async (base, latest) => ({ ring: await this.withThisDevice(await this.mergeLocal(base)), backupKey, sealedKey: latest.sealedKey }));
    });
  }

  // ---- Setting up, unlocking, starting over ----

  /** Sets the account up from this computer once the person has saved `digits` (backup version 1). */
  setUp(digits: string): Promise<void> {
    return this.serial(async () => {
      const local = this.state;
      const install = local.installKey;
      if (this.mode !== "unset" || !install) throw new Error("This account is already set up");
      const installId = await storedKeyId(install);
      // Keep the key this computer already uses if the account has used it: then nothing changes for anyone.
      const history = await this.api.getPublicKeys(this.userId);
      const used = await Promise.all(history.keys.map((k) => parseWireKey(k.publicKey)).map((jwk) => (jwk ? keyId(jwk) : null)));
      const account = used.includes(installId) ? install : await newStoredKey();
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, digits, this.userId);
      try {
        await this.writeOver(async (latest) => {
          if (latest) throw new AlreadySetUp();
          const ring = await this.mergeLocal(emptyRing(this.userId, account, await storedKeyId(account)), []);
          return { ring: await this.withThisDevice(ring), backupKey, sealedKey };
        });
      } catch (e) {
        if (e instanceof AlreadySetUp) await this.startNow();
        throw e;
      }
      this.api.touchDevice(local.deviceId).catch(() => {});
    });
  }

  /** Unlocks this computer with the recovery key and adds it to the account. */
  unlock(input: string): Promise<UnlockResult> {
    return this.serial(async () => {
      const parsed = parseRecoveryKey(input);
      if (!parsed.ok) return { ok: false, reason: "format" };
      const latest = (await this.api.getKeyBackup()).backup;
      if (!latest) return { ok: false, reason: "mismatch" };
      let backupKey: Uint8Array<ArrayBuffer>;
      try {
        backupKey = await openBackupKey(latest.sealedKey, parsed.digits, this.userId);
      } catch (e) {
        if (!(e instanceof RecoveryKeyMismatch)) throw e;
        return this.whyNot(parsed.digits, latest.version);
      }
      await this.join(backupKey);
      return { ok: true };
    });
  }

  /** Whether `digits` is an older recovery key, and when it was replaced. */
  private async whyNot(digits: string, latest: number): Promise<UnlockResult> {
    const { versions } = await this.api.listKeyBackups();
    for (const v of versions) {
      if (v.version === latest) continue;
      try {
        await openBackupKey(v.sealedKey, digits, this.userId);
      } catch {
        continue;
      }
      // Versions come newest first: the last newer one with another sealed key is the one that replaced it.
      const replacements = versions.filter((w) => w.version > v.version && w.sealedKey !== v.sealedKey);
      return { ok: false, reason: "older", replacedAt: replacements[replacements.length - 1]?.createdAt };
    }
    return { ok: false, reason: "mismatch" };
  }

  /** Adds this computer to the account with the backup key (from the recovery key or linking). */
  private async join(backupKey: Uint8Array<ArrayBuffer>): Promise<void> {
    const local = this.state;
    local.backupKey = toBase64(backupKey);
    const latest = (await this.api.getKeyBackup()).backup;
    const opened = latest && (await this.openBackup(latest));
    if (!opened) throw new Error("That key doesn't open your account's backup");
    // A removed computer comes back as a new one.
    if (opened.ring.removedDevices.includes(local.deviceId)) Object.assign(local, await newDevice());
    await this.save();
    await this.write(async (base, latest) => ({ ring: await this.withThisDevice(await this.mergeLocal(base)), backupKey, sealedKey: latest.sealedKey }));
    this.api.touchDevice(local.deviceId).catch(() => {});
  }

  /** Linking handed this computer the backup key. */
  joinWithBackupKey(backupKey: Uint8Array<ArrayBuffer>): Promise<void> {
    return this.serial(() => this.join(backupKey));
  }

  /**
   * For someone with no recovery key and no other computer: a new account key, backup key and
   * recovery key. Others keep reading earlier messages; this account's earlier keys come back
   * when an old computer is unlocked or an old recovery key is added.
   */
  startOver(digits: string, grant?: string): Promise<void> {
    return this.serial(async () => {
      if (this.mode !== "locked") throw new Error("Only a computer that can't open the backup starts over");
      const account = await newStoredKey();
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, digits, this.userId);
      await this.writeOver(async () => {
        const ring = await this.mergeLocal(emptyRing(this.userId, account, await storedKeyId(account)), [this.state.ring]);
        return { ring: await this.withThisDevice({ ...ring, devices: [], removedDevices: [] }), backupKey, sealedKey };
      }, grant);
      this.api.touchDevice(this.state.deviceId).catch(() => {});
    });
  }

  /** A new recovery key, and a new backup key with it, so the old recovery key opens no later version. */
  replaceRecoveryKey(digits: string): Promise<void> {
    return this.serial(async () => {
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, digits, this.userId);
      await this.write(async (base) => ({ ring: await this.mergeLocal(base), backupKey, sealedKey }));
    });
  }

  /**
   * Removes a computer: a new account key, backup key and recovery key. The removed computer
   * keeps what it could read but opens nothing written after.
   */
  removeDevice(deviceId: string, digits: string, grant?: string): Promise<void> {
    return this.serial(async () => {
      if (deviceId === this.state.deviceId) throw new Error("A computer can't remove itself");
      const account = await newStoredKey();
      const accountId = await storedKeyId(account);
      const backupKey = randomBytes(32);
      const sealedKey = await sealBackupKey(backupKey, digits, this.userId);
      await this.write(async (base) => {
        const ring = await addKeys(await this.mergeLocal(base), [account]);
        return {
          ring: {
            ...ring,
            current: accountId,
            devices: ring.devices.filter((d) => d.id !== deviceId),
            removedDevices: [...new Set([...ring.removedDevices, deviceId])],
          },
          backupKey,
          sealedKey,
        };
      }, grant);
      this.api.forgetDevice(deviceId).catch(() => {});
    });
  }

  /** Adds the keys of the backup an older recovery key opens (after starting over). */
  addOlderRecoveryKey(input: string): Promise<"ok" | "format" | "mismatch"> {
    return this.serial(async () => {
      const parsed = parseRecoveryKey(input);
      if (!parsed.ok) return "format";
      const own = this.state.backupKey;
      if (this.mode !== "ready" || !own) return "mismatch";
      const { versions } = await this.api.listKeyBackups();
      for (const v of versions) {
        let backupKey: Uint8Array<ArrayBuffer>;
        try {
          backupKey = await openBackupKey(v.sealedKey, parsed.digits, this.userId);
        } catch {
          continue;
        }
        const { backup } = await this.api.getKeyBackup(v.version);
        const jwk = backup && parseWireKey(backup.publicKey);
        if (!backup || !jwk) continue;
        const old = await openRing(backup.data, backupKey, this.userId, v.version, await keyId(jwk));
        const ownKey = fromBase64(own);
        await this.write(async (base, latest) => ({
          ring: await this.mergeLocal(base, [this.ring, { ...old, removedDevices: [] }]), backupKey: ownKey, sealedKey: latest.sealedKey,
        }));
        return "ok";
      }
      return "mismatch";
    });
  }

  /** A new backup version was written (dm_key_backup_changed). */
  backupChanged(version: number): Promise<void> {
    if (this.local && this.mode === "ready" && version <= this.local.version) return Promise.resolve();
    return this.start();
  }

  /** The backup key and its version, to hand to a computer being linked. */
  backupKeyForLink(): { backupKey: Uint8Array; version: number } | null {
    const local = this.local;
    return this.mode === "ready" && local?.backupKey ? { backupKey: fromBase64(local.backupKey), version: local.version } : null;
  }

  /** "Save your recovery key" is offered once per account and computer. */
  async markAskedSetup(): Promise<void> {
    this.state.askedSetup = true;
    await this.save();
  }

  // ---- People's keys, safety codes and re-sharing ----

  private contacts(): Record<string, ContactKey> {
    return mergeContacts(this.local?.contacts ?? {}, this.ring?.contacts ?? {});
  }

  /** First sightings are kept quietly; a set-up contact's new key waits for the person here. */
  private async observe(userId: string, info: Theirs): Promise<void> {
    if (this.mode === "legacy" || this.mode === "starting" || !info.current || userId === this.userId) return;
    const known = this.contacts()[userId];
    const seen: ContactKey = { keyId: info.current.id, publicKey: info.current.wire, setUp: info.setUp, seenAt: nowIso() };
    if (known && known.keyId !== seen.keyId && known.setUp && seen.setUp) {
      this.notices.set(userId, { userId, contact: seen });
      this.changed();
      return;
    }
    if (this.notices.delete(userId)) this.changed();
    if (!known || known.keyId !== seen.keyId || known.setUp !== seen.setUp) await this.remember(userId, seen);
  }

  private async remember(userId: string, contact: ContactKey): Promise<void> {
    if (this.ring && this.mode === "ready") {
      this.ring = { ...this.ring, contacts: { ...this.ring.contacts, [userId]: contact } };
      void this.sync().catch(() => {});
    } else if (this.local) {
      this.local.contacts = { ...this.local.contacts, [userId]: contact };
      await this.save();
    }
  }

  /** The person here accepted a contact's new key. */
  async acknowledge(userId: string): Promise<void> {
    const notice = this.notices.get(userId);
    if (!notice) return;
    this.notices.delete(userId);
    await this.remember(userId, notice.contact);
    this.changed();
  }

  /** The conversation's safety code, from both people's current keys. */
  async safetyCode(otherUserId: string): Promise<string | null> {
    const info = await this.their(otherUserId);
    if (!this.sendKey || !info.current) return null;
    return safetyCode(
      { userId: this.userId, key: await rawPublic(this.sendKey.publicKey) },
      { userId: otherUserId, key: await rawPublic(info.current.publicKey) },
    );
  }

  /**
   * Shares with the other person, after their key changed, every conversation key this
   * computer can derive for their earlier keys, sealed under the current conversation key.
   * Only on the person here's word, once they compared safety codes.
   */
  async reshare(dmChannelId: string, otherUserId: string): Promise<number> {
    const info = await this.their(otherUserId, true);
    if (!this.sendKey || !info.current) throw new Error("No keys to share with");
    const conv = await this.conversation(dmChannelId, otherUserId);
    const keys = await conv.earlierKeys(info.current.id);
    const cipher = await conv.pairKey(this.sendKey, info.current);
    const body = utf8(JSON.stringify({ keys: keys.map((k) => toBase64(k)) }));
    await this.api.shareKeys(dmChannelId, await seal(cipher, body, aad(RESHARE, dmChannelId, this.userId, info.current.id)));
    return keys.length;
  }

  /** Takes in conversation keys the other person re-shared; true when any were new. */
  async receiveShares(dmChannelId: string, otherUserId: string): Promise<boolean> {
    const { items } = await this.api.getKeyShares(dmChannelId);
    const info = await this.their(otherUserId, true);
    const conv = await this.conversation(dmChannelId, otherUserId);
    const have = new Set(this.conversationKeys()[dmChannelId] ?? []);
    const added: string[] = [];
    for (const item of items.filter((i) => i.senderId === otherUserId)) {
      for (const mine of this.mine) {
        for (const theirs of info.keys) {
          let plain: Uint8Array;
          try {
            plain = await open(await conv.pairKey(mine, theirs), item.data, aad(RESHARE, dmChannelId, otherUserId, mine.id));
          } catch {
            continue;
          }
          const keys: unknown = JSON.parse(new TextDecoder().decode(plain)).keys;
          for (const key of Array.isArray(keys) ? keys : []) {
            if (typeof key === "string" && !have.has(key)) {
              have.add(key);
              added.push(key);
            }
          }
        }
      }
    }
    if (added.length === 0) return false;
    const local = this.state;
    if (this.ring && this.mode === "ready") {
      this.ring = { ...this.ring, conversationKeys: mergeConversationKeys(this.ring.conversationKeys, { [dmChannelId]: added }) };
      void this.sync().catch(() => {});
    } else {
      local.conversationKeys = mergeConversationKeys(local.conversationKeys, { [dmChannelId]: added });
      await this.save();
    }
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
