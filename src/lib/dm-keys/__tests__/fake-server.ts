// The server's DM key rules (crates/server/src/routes/keys.rs, ws/handler/dm.rs) in memory, for
// tests that run several computers against one server. crates/server/tests/dm_keys_test.rs holds
// the real server to the same rules. `legacy` answers as a server from before key backups.
import { ApiError } from "@/lib/api/base.js";
import type { DeviceSeen, KeyBackup, KeyBackupWrite, KeyChange, KeyShare, PublicKeyHistory } from "@/lib/api/dmKeys.js";
import type { DMMessage } from "@/types/shared.js";
import { messageHeader } from "@/lib/crypto.js";
import type { DMKeysApi } from "../account.js";
import { fromBase64, importPublic, keyId, parseWireKey, toBase64, utf8, verify } from "../primitives.js";

type Event =
  | { type: "dm_key_changed"; userId: string }
  | { type: "dm_key_backup_changed"; version: number }
  | { type: "dm_key_share"; dmChannelId: string };

interface User {
  current: string | null;
  history: Map<string, { firstSeen: string; lastSeen: string }>;
  backups: KeyBackup[];
  devices: Map<string, DeviceSeen>;
  removedDevices: Set<string>;
  /** Each computer's signing key, from the first session that claimed its id with it. */
  signingKeys: Map<string, string>;
  /** Each version's writeVerifier, by version. */
  verifiers: Map<number, string>;
}

/** A public key's id, as the apps make it (primitives.ts keyId). */
async function wireKeyId(wire: string): Promise<string> {
  const jwk = parseWireKey(wire);
  return jwk ? keyId(jwk) : "";
}

/** SHA-256 (base64) of a base64 value's bytes. */
async function sha256Base64(value: string): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64(value))));
}

/** SHA-256 of a session token, base64. */
async function sessionHashOf(session: string): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(session))));
}

let clock = Date.parse("2026-12-06T12:00:00Z");
const tick = () => new Date((clock += 1000)).toISOString();

// keys.rs's limits.
const MAX_HISTORY = 256;
const KEPT_VERSIONS = 8;
const KEPT_EARLIER_SEALS = 8;
const KEPT_SHARES = 16;
/** A public key as the apps send it: base64 of a JWK for a point on P-256. */
async function validKey(key: string): Promise<boolean> {
  const jwk = key.length > 0 && key.length <= 1024 ? parseWireKey(key) : null;
  return !!jwk && (await importPublic(jwk).then(() => true, () => false));
}
/** A computer's id as both apps make it, and as the server takes it (keys.rs valid_device_id): 16 characters of base64url. */
const validDeviceId = (id: string) => /^[A-Za-z0-9_-]{16}$/.test(id);
async function validBackup(w: KeyBackupWrite): Promise<boolean> {
  const keys = await Promise.all([w.publicKey, ...w.pastPublicKeys].map(validKey));
  return keys.every(Boolean) && shapeOk(w);
}
function shapeOk(w: KeyBackupWrite): boolean {
  const devices = Object.entries(w.deviceKeys);
  return w.expectedVersion >= 0 && w.pastPublicKeys.length <= 256 && (w.writer === undefined || validDeviceId(w.writer))
    && (w.signature === undefined || (w.signature.length > 0 && w.signature.length <= 256))
    && (w.removeDevices ?? []).every(validDeviceId)
    && w.sealedKey.length > 0 && w.sealedKey.length <= 1024 && w.data.length > 0 && w.data.length <= 1 << 20
    && devices.length <= 64 && devices.every(([id, sealed]) => validDeviceId(id) && typeof sealed === "string" && sealed.length > 0 && sealed.length <= 1024);
}

export class FakeServer {
  readonly users = new Map<string, User>();
  readonly dms = new Map<string, [string, string]>();
  readonly messages: DMMessage[] = [];
  readonly shares: (KeyShare & { dmChannelId: string; recipientId: string })[] = [];
  private readonly listeners = new Map<string, Set<(event: Event) => Promise<unknown> | unknown>>();
  private pending: Promise<unknown>[] = [];
  private held: (() => void)[] | null = null;
  private holding: string | null = null;
  calls: string[] = [];
  /** Backup writes refused because another was written first. */
  conflicts = 0;
  /** Fresh Athion approvals not yet used: grant to the user it was given to, and the change it allows if named. */
  private readonly grants = new Map<string, { userId: string; change?: KeyChange }>();
  private grantsMade = 0;
  /** Signed-in sessions, one for each apiFor() (a computer signing in): session to user. */
  private readonly sessions = new Map<string, string>();
  /** Which computer each session said it is. */
  private readonly sessionDevice = new Map<string, string>();
  /** Calls in progress through apiFor(), which settle() waits for. */
  private readonly inFlight = new Set<Promise<unknown>>();

  /**
   * Setting up needs an approval too, as on the real server (keys.rs). Off unless a test turns it
   * on: most tests set accounts up without one, and the Rust tests hold the server to the rule.
   */
  requireSetupApproval = false;

  constructor(public legacy = false) {}

  /**
   * As the server after `userId` confirmed with their Athion password: a grant for one key change;
   * for exactly `change` when given (as the real server always is), else for any (tests that
   * aren't about it).
   */
  approve(userId: string, change?: KeyChange): string {
    // Numbered by a counter: by the map's size, a grant made after one was used could take the
    // name of one still waiting, and with it replace the change that one allows.
    const grant = `grant-${++this.grantsMade}-${userId}`;
    this.grants.set(grant, { userId, change });
    return grant;
  }

  user(id: string): User {
    let u = this.users.get(id);
    if (!u) {
      u = { current: null, history: new Map(), backups: [], devices: new Map(), removedDevices: new Set(), signingKeys: new Map(), verifiers: new Map() };
      this.users.set(id, u);
    }
    return u;
  }

  dm(id: string, a: string, b: string) {
    this.dms.set(id, [a, b]);
    this.user(a);
    this.user(b);
  }

  /** A gateway connection of `userId`: gets the events the server sends that user. */
  connect(userId: string, handler: (event: Event) => Promise<unknown> | unknown): () => void {
    let set = this.listeners.get(userId);
    if (!set) this.listeners.set(userId, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  private emit(userId: string, event: Event) {
    for (const handler of this.listeners.get(userId) ?? []) this.pending.push(Promise.resolve().then(() => handler(event)));
  }

  /** `userId`'s backup writes wait at the door until releaseWrites(): for writers that race. */
  holdWrites(userId: string) {
    this.held = [];
    this.holding = userId;
  }

  async writesWaiting(count: number): Promise<void> {
    for (let i = 0; i < 2000 && (this.held?.length ?? 0) < count; i++) await new Promise((r) => setTimeout(r, 1));
    if ((this.held?.length ?? 0) < count) throw new Error(`only ${this.held?.length} writes arrived`);
  }

  releaseWrites() {
    const held = this.held ?? [];
    this.held = null;
    for (const go of held) go();
  }

  /** Waits until every event sent so far, and the work it started, is done. */
  /**
   * Waits until no event is pending and no call is in progress, including work they start in the
   * background (a computer writing a pin it just learned). While writes are held, events only.
   */
  async settle(): Promise<void> {
    for (let quiet = 0, rounds = 0; quiet < 3 && rounds < 500; rounds++) {
      await new Promise((r) => setTimeout(r, 0));
      const calls = this.held ? [] : [...this.inFlight];
      if (!this.pending.length && !calls.length) {
        quiet++;
        continue;
      }
      quiet = 0;
      const now = [...this.pending, ...calls];
      this.pending = [];
      await Promise.allSettled(now);
    }
  }

  private partners(userId: string): string[] {
    return [...this.dms.values()].filter((p) => p.includes(userId)).map(([a, b]) => (a === userId ? b : a)).filter((id) => id !== userId);
  }

  private record(userId: string, key: string) {
    const user = this.user(userId);
    const now = tick();
    const known = user.history.get(key);
    user.history.set(key, { firstSeen: known?.firstSeen ?? now, lastSeen: now });
  }

  /** The most recently seen MAX_HISTORY keys, and the current one. */
  private trimHistory(userId: string) {
    const user = this.user(userId);
    const keep = new Set([...user.history].sort(([, a], [, b]) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, MAX_HISTORY).map(([k]) => k));
    for (const key of user.history.keys()) if (!keep.has(key) && key !== user.current) user.history.delete(key);
  }

  /**
   * Also keep, as keys.rs prune_versions does, the newest version each computer that started
   * (dm_devices: it touched, and wasn't removed) wrote. Off by default: the tests written before
   * review 6 ran without it; the scenario simulator's extended runs turn it on.
   */
  realPrune = false;

  /** The newest KEPT_VERSIONS, and the newest version of up to KEPT_EARLIER_SEALS older sealed keys. */
  private pruneVersions(userId: string) {
    const user = this.user(userId);
    const newest = user.backups.slice(-KEPT_VERSIONS);
    const recent = new Set(newest.map((b) => b.sealedKey));
    const earlier = new Map<string, KeyBackup>();
    for (const b of user.backups.slice(0, -KEPT_VERSIONS)) if (!recent.has(b.sealedKey)) earlier.set(b.sealedKey, b);
    const kept = [...earlier.values()].sort((a, b) => b.version - a.version).slice(0, KEPT_EARLIER_SEALS);
    if (this.realPrune) {
      const writers = new Map<string, KeyBackup>();
      for (const b of user.backups) if (b.writer && user.devices.has(b.writer)) writers.set(b.writer, b);
      for (const b of writers.values()) if (!newest.includes(b) && !kept.includes(b)) kept.push(b);
    }
    user.backups = [...kept.sort((a, b) => a.version - b.version), ...newest];
  }

  private setCurrent(userId: string, key: string, firstBackup = false) {
    const user = this.user(userId);
    const previous = user.current;
    user.current = key;
    if (firstBackup || previous !== key) for (const partner of this.partners(userId)) this.emit(partner, { type: "dm_key_changed", userId });
  }

  /**
   * As the gateway stores a DM; `id` as the app chose it (the server stores it once under that id),
   * else a new one. `oldApp` for a session that never said which computer it is (a 0.6 app, or a
   * fresh sign-in on a removed computer): once the account set up, the server drops what it sends
   * (ws/handler/dm.rs send_dm), and this answers null. Without it, the server stores what it is
   * given: as an honest server from one of the account's computers, or as a compromised one.
   */
  sendDm(senderId: string, dmChannelId: string, ciphertext: string, mlsEpoch?: number, oldApp?: false, id?: string): DMMessage;
  sendDm(senderId: string, dmChannelId: string, ciphertext: string, mlsEpoch: number, oldApp: boolean, id?: string): DMMessage | null;
  sendDm(senderId: string, dmChannelId: string, ciphertext: string, mlsEpoch = 1, oldApp = false, id?: string): DMMessage | null {
    const pair = this.dms.get(dmChannelId);
    if (!pair?.includes(senderId)) throw new Error("not in this DM");
    if (id && this.messages.some((m) => m.id === id)) throw new Error("a message with that id is stored already");
    if (oldApp && !this.legacy && this.user(senderId).backups.length > 0) {
      this.dropped++;
      return null;
    }
    const message = { id: id ?? `m${this.messages.length + 1}`, dmChannelId, senderId, ciphertext, mlsEpoch, createdAt: tick() };
    this.messages.push(message);
    return message;
  }

  /** DMs dropped because the sending session wasn't one of its set-up account's computers. */
  dropped = 0;

  /**
   * As the gateway stores a note to yourself (ws/handler/dm.rs send_note): only v2, under the id it
   * names, saying the account set up, sealed from and to the key the account's latest version names;
   * nothing before the account set up. Anything else is refused: this throws, as the app hears the
   * refusal. Checked against the latest version as it is when the note is stored.
   */
  async sendNote(senderId: string, dmChannelId: string, ciphertext: string, id?: string): Promise<DMMessage> {
    const pair = this.dms.get(dmChannelId);
    if (!pair || pair[0] !== senderId || pair[1] !== senderId) throw new Error("not this person's notes");
    for (;;) {
      const latest = this.user(senderId).backups[this.user(senderId).backups.length - 1];
      const current = latest ? await wireKeyId(latest.publicKey) : null;
      // A version written while the key's id was worked out: check against that one.
      if (this.user(senderId).backups[this.user(senderId).backups.length - 1] !== latest) continue;
      const header = messageHeader(ciphertext);
      if (!current || !header || !id || header.id !== id || !header.setUp || header.from !== current || header.to !== current) {
        this.refusedNotes++;
        throw new Error("Not sent: your account's key changed just now. Send it again.");
      }
      return this.sendDm(senderId, dmChannelId, ciphertext, 1, false, id);
    }
  }

  /** Notes to yourself refused (sendNote). */
  refusedNotes = 0;

  /** A message stored as given, past every rule: a compromised server's (or one it lets anyone write). */
  forgeDm(senderId: string, dmChannelId: string, ciphertext: string, id: string): DMMessage {
    const message = { id, dmChannelId, senderId, ciphertext, mlsEpoch: 1, createdAt: tick() };
    this.messages.push(message);
    return message;
  }

  /**
   * A version put straight on the server, as a compromised server could (or a computer it lets
   * write): `verifier` is the hash of the write key its next writer must show, when it has one.
   */
  inject(userId: string, v: Omit<KeyBackup, "version" | "createdAt">, verifier?: string): KeyBackup {
    const user = this.user(userId);
    const version = (user.backups[user.backups.length - 1]?.version ?? 0) + 1;
    const backup: KeyBackup = { ...v, version, createdAt: tick() };
    user.backups.push(backup);
    if (verifier) user.verifiers.set(version, verifier);
    this.pruneVersions(userId);
    this.emit(userId, { type: "dm_key_backup_changed", version });
    return backup;
  }

  /** The sessions, and which computer each said it is, as a backup of the database holds them. */
  saveSessions(): { sessions: Map<string, string>; devices: Map<string, string> } {
    return { sessions: new Map(this.sessions), devices: new Map(this.sessionDevice) };
  }

  /** Puts back what saveSessions() saved, as restoring the database does: sessions made since answer 401. */
  restoreSessions(saved: { sessions: Map<string, string>; devices: Map<string, string> }): void {
    this.sessions.clear();
    for (const [k, v] of saved.sessions) this.sessions.set(k, v);
    this.sessionDevice.clear();
    for (const [k, v] of saved.devices) this.sessionDevice.set(k, v);
  }

  /** A session signed out by the server answers 401 to everything. */
  signedIn(session: string): boolean {
    return this.sessions.has(session);
  }

  /** Each apiFor() session's token, by the routes object it handed out. */
  private readonly sessionOf = new WeakMap<object, string>();

  /** The computer the session behind `api` said it is (touchDevice), if it is still signed in. */
  boundDevice(api: DMKeysApi): string | undefined {
    const session = this.sessionOf.get(api);
    return session && this.sessions.has(session) ? this.sessionDevice.get(session) : undefined;
  }

  /** The routes as `userId` calls them, in a session of their own until the server signs it out. */
  apiFor(userId: string): DMKeysApi {
    const session = `session-${this.sessions.size + 1}-${Math.random().toString(36).slice(2)}`;
    this.sessions.set(session, userId);
    const routes = this.routesFor(userId, session);
    const api = Object.fromEntries(Object.entries(routes).map(([name, route]) => [name, (...args: unknown[]) => {
      if (!this.sessions.has(session)) return Promise.reject(new ApiError(401, { error: "Not signed in" }));
      const call = (route as (...a: unknown[]) => Promise<unknown>)(...args);
      this.inFlight.add(call);
      const done = () => this.inFlight.delete(call);
      call.then(done, done);
      return call;
    }])) as unknown as DMKeysApi;
    this.sessionOf.set(api, session);
    return api;
  }

  private routesFor(userId: string, session: string): DMKeysApi {
    const notFound = () => {
      if (this.legacy) throw new ApiError(404, {});
    };
    const call = (name: string) => this.calls.push(`${userId}:${name}`);
    return {
      setPublicKey: async (publicKey) => {
        call("setPublicKey");
        if (!(await validKey(publicKey))) throw new ApiError(400, { error: "Invalid public key" });
        // Once set up, nothing a 0.6 app (or a stolen session) uploads goes into the history.
        if (!this.legacy && this.user(userId).backups.length > 0) throw new ApiError(409, { error: "This account's DM key comes from its key backup" });
        this.record(userId, publicKey);
        this.setCurrent(userId, publicKey);
        this.trimHistory(userId);
      },
      getPublicKey: async (id) => ({ publicKey: this.user(id).current }),
      getPublicKeys: async (id): Promise<PublicKeyHistory> => {
        notFound();
        const u = this.user(id);
        const keys = [...u.history].sort(([, a], [, b]) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, MAX_HISTORY).map(([publicKey]) => ({ publicKey }));
        return { current: u.current, setUp: u.backups.length > 0, keys };
      },
      getKeyBackup: async (version) => {
        notFound();
        const backups = this.user(userId).backups;
        if (version === undefined) return { backup: backups[backups.length - 1] ?? null };
        const found = backups.find((b) => b.version === version);
        if (!found) throw new ApiError(404, { error: "No such backup version" });
        return { backup: found };
      },
      listKeyBackups: async () => {
        notFound();
        return { versions: [...this.user(userId).backups].reverse().map(({ version, sealedKey, createdAt }) => ({ version, sealedKey, createdAt })) };
      },
      putKeyBackup: async (write: KeyBackupWrite, grant?: string) => {
        notFound();
        call("putKeyBackup");
        if (!(await validBackup(write))) throw new ApiError(400, { error: "Invalid key backup" });
        if (this.held && this.holding === userId) await new Promise<void>((go) => this.held!.push(go));
        // Worked out before the version check: from it to storing the version nothing waits, as
        // the real server does both in one transaction.
        const newKeyId = await wireKeyId(write.publicKey);
        const shown = write.writeProof ? await sha256Base64(write.writeProof) : null;
        const user = this.user(userId);
        const latest = user.backups[user.backups.length - 1]?.version ?? 0;
        if (write.expectedVersion !== latest) {
          this.conflicts++;
          throw new ApiError(409, { error: "The key backup changed meanwhile", version: latest });
        }
        // Once set up, a new key needs a fresh approval, used up by the change.
        const changesKey = (latest === 0 && this.requireSetupApproval) || (latest > 0 && user.current !== null && user.current !== write.publicKey);
        const given = grant ? this.grants.get(grant) : undefined;
        // As keys.rs infers it: start over signs the others out; a rotation removes nobody.
        const wanted: KeyChange = latest === 0
          ? { action: "setup", keyId: newKeyId }
          : write.signOutOthers
            ? { action: "start-over", keyId: newKeyId }
            : !write.removeDevices?.length
              ? { action: "rotate", keyId: newKeyId }
              : write.removeDevices.length === 1
                ? { action: "remove", deviceId: write.removeDevices[0], keyId: newKeyId }
                : { action: "start-over", keyId: newKeyId };
        const allowed = !given?.change || JSON.stringify(given.change) === JSON.stringify(wanted);
        const approved = changesKey && given?.userId === userId && allowed;
        // Once set up, only a computer of the account writes, as itself, holding the latest
        // version's backup key (keys.rs put_backup).
        if (latest > 0 && this.sessionDevice.get(session) !== write.writer) {
          throw new ApiError(403, { error: "Only one of your computers can change your key backup" });
        }
        if (Object.keys(write.deviceKeys).some((id) => user.removedDevices.has(id))) {
          throw new ApiError(400, { error: "A removed computer can't come back into your key backup" });
        }
        if (latest > 0 && !approved && (!shown || shown !== user.verifiers.get(latest))) {
          throw new ApiError(403, { error: "Only a computer that holds your backup key can change it" });
        }
        if (changesKey && !approved) {
          throw new ApiError(403, { error: "Changing your encryption key needs you to approve it in Athion first", reauth: true });
        }
        if ((write.removeDevices ?? []).length > 0 && !approved) throw new ApiError(400, { error: "Removing a computer gives the account a new key" });
        if (write.signOutOthers && !approved) throw new ApiError(400, { error: "Signing out your other sessions comes with starting over" });
        // Seals: a new one only for the writer itself; one the latest had is left out only by an
        // approved key change (keys.rs put_backup).
        if (latest > 0) {
          const previous = user.backups[user.backups.length - 1].deviceKeys;
          if (Object.keys(write.deviceKeys).some((id) => !(id in previous) && id !== write.writer)) {
            throw new ApiError(400, { error: "A version seals your backup key only for your computers and the one writing it" });
          }
          if (!approved && Object.keys(previous).some((id) => !(id in write.deviceKeys))) {
            throw new ApiError(400, { error: "A computer leaves your key backup only when you remove it" });
          }
        }
        if (approved) this.grants.delete(grant!);
        const version = latest + 1;
        const { publicKey, sealedKey, deviceKeys, data, writer, signature } = write;
        const createdAt = tick();
        user.backups.push({ version, publicKey, sealedKey, deviceKeys, data, createdAt, writer: writer ?? null, signature: signature ?? null });
        user.verifiers.set(version, write.writeVerifier);
        // Keys others read with: the first backup's and approved changes' only.
        for (const key of [...write.pastPublicKeys, publicKey]) if (latest === 0 || approved || user.history.has(key)) this.record(userId, key);
        for (const id of write.removeDevices ?? []) {
          user.removedDevices.add(id);
          user.devices.delete(id);
        }
        // (The real server also signs out a removed computer's sessions; here it stays signed in,
        // so tests can see what it still reads.)
        if (write.signOutOthers) {
          for (const [other, owner] of [...this.sessions]) if (owner === userId && other !== session) this.sessions.delete(other);
        }
        this.pruneVersions(userId);
        this.setCurrent(userId, publicKey, latest === 0);
        this.trimHistory(userId);
        this.emit(userId, { type: "dm_key_backup_changed", version });
        return { version, createdAt };
      },
      sessionHash: () => sessionHashOf(session),
      touchDevice: async (id, claim) => {
        notFound();
        if (!validDeviceId(id)) throw new ApiError(400, { error: "Invalid device id" });
        const user = this.user(userId);
        if (user.removedDevices.has(id)) throw new ApiError(410, { error: "This computer was removed from your account" });
        // A session is a computer only if it proves it holds the signing key that computer
        // first claimed its id with (keys.rs touch_device).
        const bound = this.sessionDevice.get(session);
        if (bound && bound !== id) throw new ApiError(409, { error: "This session belongs to another computer" });
        const statement = utf8(JSON.stringify(["flux-dm-session-v1", userId, id, await sessionHashOf(session)]));
        const proven = async (key: string) => {
          const jwk = parseWireKey(key);
          return !!claim && !!jwk && (await verify(jwk, claim.proof, statement).catch(() => false));
        };
        const newKey = claim && (await proven(claim.signingKey)) ? claim.signingKey : null;
        if (!bound) {
          const registered = user.signingKeys.get(id);
          const taken = [...this.sessionDevice].some(([s, d]) => d === id && this.sessions.get(s) === userId);
          if (registered ? !(await proven(registered)) : taken || (!!claim && !newKey)) {
            throw new ApiError(409, { error: "Another computer of yours has this id" });
          }
          this.sessionDevice.set(session, id);
        }
        if (newKey && !user.signingKeys.has(id)) user.signingKeys.set(id, newKey);
        const now = tick();
        const devices = this.user(userId).devices;
        devices.set(id, { id, createdAt: devices.get(id)?.createdAt ?? now, lastSeen: now });
      },
      listDevices: async () => {
        notFound();
        return [...this.user(userId).devices.values()];
      },
      shareKeys: async (dmChannelId, data) => {
        notFound();
        const pair = this.dms.get(dmChannelId);
        if (!pair?.includes(userId)) throw new ApiError(403, { error: "Not a participant in this DM" });
        // Once set up, only one of the account's computers shares keys (keys.rs share_keys).
        const backups = this.user(userId).backups;
        const device = this.sessionDevice.get(session);
        if (backups.length > 0 && !(device && backups[backups.length - 1].deviceKeys[device])) {
          throw new ApiError(403, { error: "Only one of your computers can share your keys" });
        }
        const recipientId = pair[0] === userId ? pair[1] : pair[0];
        this.shares.push({ id: `s${this.shares.length + 1}`, dmChannelId, senderId: userId, recipientId, data, createdAt: tick() });
        const mine = this.shares.filter((share) => share.dmChannelId === dmChannelId && share.senderId === userId);
        for (const old of mine.slice(0, -KEPT_SHARES)) this.shares.splice(this.shares.indexOf(old), 1);
        this.emit(recipientId, { type: "dm_key_share", dmChannelId });
      },
      getKeyShares: async (dmChannelId) => {
        notFound();
        const pair = this.dms.get(dmChannelId);
        if (!pair?.includes(userId)) throw new ApiError(403, { error: "Not a participant in this DM" });
        return { items: this.shares.filter((s) => s.dmChannelId === dmChannelId && s.recipientId === userId) };
      },
    };
  }
}
