// A randomized scenario simulator over the real client code (DMKeyAccount) and the fake server
// (fake-server.ts): sequences of real operations by Alice's computers (two to four) and Bob's (one
// or two), a stolen computer of Alice's that writes hostile versions within the server's rules,
// failed and lost writes, restores of the server's database to an earlier snapshot, and a server
// that lies about Bob's key. Invariants are checked after every step, and the sequence ends with a
// quiet period in which Alice does only what the app offers her (docs/E2EE.md). A sequence is a
// list of steps drawn from a seed, so a failure replays; shrink() cuts it to a minimal one.
import type { DMMessage } from "@/types/shared.js";
import type { PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { decrypt, decryptV2, deriveDMKey, messageHeader, newMessageId, encryptV2 } from "@/lib/crypto.js";
import type { DMKeysApi } from "../account.js";
import { generateDeviceKey, generateSigningKey, importPrivate, importPublic, keyId, parseWireKey, randomBytes, sign, toBase64Url, toWireKey } from "../primitives.js";
import { generateRecoveryKey } from "../recovery-key.js";
import { deviceStatement, newStoredKey, type Ring, type RingDevice, type StoredKey } from "../ring.js";
import { Computer, link } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ordinaryWrite } from "./hostile.js";

const DM = "dm-ab";

/** A small, fast, seeded generator (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a step does, with two numbers that pick among what is possible when it runs. */
const WEIGHTS = {
  aliceSends: 10, bobSends: 8, addByKey: 3, addByLink: 3, remove: 4, newRecoveryKey: 3, restart: 6, sleep: 4,
  wake: 5, failNextWrite: 3, loseNextAnswer: 2, snapshot: 3, restore: 2, putBack: 4, unlock: 3, bobSetsUp: 2,
  bobAdds: 1, steal: 2, hostileWrite: 5, thiefLinks: 2, lie: 1, startOver: 1, forge: 2,
} as const;
type OpName = keyof typeof WEIGHTS;
export interface Step {
  op: OpName;
  a: number;
  b: number;
}

/** `length` steps drawn from `seed`. */
export function generate(seed: number, length: number): Step[] {
  const rnd = prng(seed);
  const names = Object.keys(WEIGHTS) as OpName[];
  const total = names.reduce((sum, n) => sum + WEIGHTS[n], 0);
  const steps: Step[] = [];
  for (let i = 0; i < length; i++) {
    let r = rnd() * total;
    let op = names[0];
    for (const n of names) {
      r -= WEIGHTS[n];
      if (r < 0) {
        op = n;
        break;
      }
    }
    steps.push({ op, a: Math.floor(rnd() * 1000), b: Math.floor(rnd() * 1000) });
  }
  return steps;
}

/** An invariant that doesn't hold: which one, and what was seen. */
export class Violation extends Error {
  constructor(readonly invariant: string, detail: string) {
    super(`${invariant}: ${detail}`);
  }
}

interface Comp {
  name: string;
  user: "alice" | "bob";
  c: Computer;
  /** One of its account's computers (not removed). */
  in: boolean;
  online: boolean;
  /** In the thief's hands: it acts against Alice from then on. */
  stolen: boolean;
  /** The account keys it held, as a thief keeps them (when stolen, and when removed). */
  loot: StoredKey[];
  /** Messages it read as they were sent: it must go on reading them while it is honest. */
  readable: Set<string>;
  /** Its id when it was removed (a removed computer that starts again takes a new one). */
  removedId?: string;
  /**
   * The first key it took for Bob. One the server swapped in is taken on trust (todo.md): while
   * it still seals to that key, it doesn't count as knowing he set up.
   */
  firstBobKey?: string;
}

interface Sent {
  message: DMMessage;
  text: string;
  from: "alice" | "bob";
  /** Made by a lying server, not by its sender: no honest computer may show it as theirs. */
  forged?: boolean;
  /** Computers whose removal stood (the server had it) when it was sent: they must not read it. */
  removedWhenSent: string[];
}

interface Snapshot {
  users: Map<string, unknown>;
  sessions: ReturnType<FakeServer["saveSessions"]>;
}

/** Deep enough a copy of a fake server user record to put it back later (a database restore). */
function copyUser(u: ReturnType<FakeServer["user"]>) {
  return {
    current: u.current, history: new Map(u.history), backups: [...u.backups], devices: new Map(u.devices),
    removedDevices: new Set(u.removedDevices), signingKeys: new Map(u.signingKeys), verifiers: new Map(u.verifiers),
  };
}

/** A computer that tells the world who is signing in, so faults can be aimed at it. */
class SimComputer extends Computer {
  constructor(server: FakeServer, name: string, private readonly world: World) {
    super(server, name);
  }

  override signIn(userId: string) {
    this.world.signingIn = this.name;
    return super.signIn(userId);
  }
}

class World {
  readonly server = new FakeServer();
  readonly comps: Comp[] = [];
  readonly sent: Sent[] = [];
  readonly snapshots: Snapshot[] = [];
  readonly log: string[] = [];
  /** Alice's recovery keys, newest last (the person keeps the ones they saved). */
  readonly aliceKeys: string[] = [];
  bobKey: string | null = null;
  signingIn: string | null = null;
  /** Where the quiet period says what the person couldn't do (for reading a failure). */
  readonly notes: string[] = [];
  private note(text: string) {
    this.notes.push(text);
  }
  /** The next backup write of a computer: fails ("fail"), or lands with its answer lost ("lose"). */
  private readonly faults = new Map<string, "fail" | "lose">();
  /** A key the server hands Alice as Bob's, and whether it says he is set up. */
  swap: { key: StoredKey; wire: string; id: string; setUp: boolean } | null = null;
  private counter = 0;

  constructor() {
    this.server.dm(DM, "alice", "bob");
    const honest = this.server.apiFor.bind(this.server);
    this.server.apiFor = (userId: string) => {
      const owner = this.signingIn ?? "";
      this.signingIn = null;
      const api = honest(userId);
      return new Proxy(api, {
        get: (target, name: keyof DMKeysApi) => {
          if (name === "putKeyBackup") {
            return async (...args: Parameters<DMKeysApi["putKeyBackup"]>) => {
              const fault = this.faults.get(owner);
              if (!fault) return target.putKeyBackup(...args);
              this.faults.delete(owner);
              if (fault === "lose") await target.putKeyBackup(...args).catch(() => {});
              throw new TypeError("Failed to fetch");
            };
          }
          if (name === "getPublicKeys" && userId === "alice") {
            return async (id: string): Promise<PublicKeyHistory> => {
              const real = await target.getPublicKeys(id);
              const swap = this.swap;
              return id === "bob" && swap ? { current: swap.wire, setUp: swap.setUp, keys: [{ publicKey: swap.wire }, ...real.keys] } : real;
            };
          }
          return target[name];
        },
      });
    };
  }

  // ---- Who can do what ----

  private named(user: "alice" | "bob") {
    return this.comps.filter((x) => x.user === user);
  }

  /** Alice's honest computers still in the account. */
  honest(): Comp[] {
    return this.comps.filter((x) => x.user === "alice" && x.in && !x.stolen);
  }

  private pick<T>(list: T[], n: number): T | null {
    return list.length ? list[n % list.length] : null;
  }

  private async newComputer(user: "alice" | "bob", label: string, stolen = false): Promise<Comp> {
    const name = `${label}-${++this.counter}`;
    const comp: Comp = { name, user, c: new SimComputer(this.server, name, this), in: true, online: true, stolen, loot: [], readable: new Set() };
    this.comps.push(comp);
    return comp;
  }

  // ---- Setting the scene ----

  /** Alice with a Mac (set up) and a laptop (by her recovery key); Bob with one computer, not set up. */
  async start(): Promise<void> {
    const mac = await this.newComputer("alice", "Mac");
    await mac.c.signIn("alice");
    const recovery = generateRecoveryKey();
    await mac.c.account.setUp(recovery);
    this.aliceKeys.push(recovery);
    const laptop = await this.newComputer("alice", "Laptop");
    await laptop.c.signIn("alice");
    await laptop.c.account.unlock(recovery);
    const bob = await this.newComputer("bob", "BobPC");
    await bob.c.signIn("bob");
    await this.server.settle();
    // They have met: each has the other's key.
    await this.aliceSends(0, 0);
    await this.bobSends(0, 0);
    this.noteFirstSightings();
  }

  // ---- Steps ----

  async run(step: Step, index: number): Promise<void> {
    this.log.push(`${index}: ${step.op}(${step.a}, ${step.b})`);
    await this[step.op](step.a, step.b);
    await this.server.settle();
    this.noteFirstSightings();
  }

  /** The first key each computer of Alice's took for Bob, as it first shows one. */
  private noteFirstSightings(): void {
    for (const c of this.comps.filter((x) => x.user === "alice" && x.firstBobKey === undefined)) {
      const first = this.contactOf(c, "bob")?.keyId;
      if (first) c.firstBobKey = first;
    }
  }

  private ready(c: Comp) {
    return c.online && c.c.account.mode === "ready";
  }

  async aliceSends(a: number, _b: number): Promise<void> {
    const from = this.pick(this.honest().filter((x) => this.ready(x)), a);
    if (from) await this.send(from, "bob");
  }

  async bobSends(a: number, _b: number): Promise<void> {
    const from = this.pick(this.named("bob").filter((x) => this.ready(x) || (x.online && x.c.account.mode === "unset")), a);
    if (from) await this.send(from, "alice");
  }

  private async send(from: Comp, to: "alice" | "bob"): Promise<void> {
    const text = `${from.name} #${this.sent.length + 1}`;
    const kept = to === "bob" ? this.contactOf(from, "bob") : undefined;
    // Took the server's key at first sight (it met Bob through the lie) and still seals to it.
    const fooled = !!this.swap && from.firstBobKey === this.swap.id && kept?.keyId === this.swap.id;
    const knewSetUp = !!kept?.setUp && !fooled;
    let message: DMMessage;
    try {
      message = await from.c.send(DM, to, text);
    } catch {
      return; // Held, out of date, locked: nothing is sent, as the app says.
    }
    const sent: Sent = { message, text, from: from.user, removedWhenSent: this.removedNow() };
    this.sent.push(sent);
    // A set-up Bob, known as such here, never gets a message sealed to a key the server swapped in.
    if (knewSetUp && this.swap && (await this.sealedTo(this.swap.key, message))) {
      throw new Violation("sealed-to-swapped-key", `${from.name} knew Bob set up, yet sealed "${text}" to the server's key`);
    }
    await this.checkNew(sent);
  }

  /** What `c` keeps for `userId` (the accepted key, whether they set up). */
  private contactOf(c: Comp, userId: string) {
    const local = c.c.account.local;
    return local?.contacts[userId] ?? c.c.account.ring?.contacts[userId] ?? local?.ring?.contacts[userId];
  }

  async addByKey(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const comp = await this.newComputer("alice", "PC");
    await comp.c.signIn("alice");
    await this.unlockWithKnownKeys(comp, a);
  }

  async addByLink(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const from = this.pick(this.honest().filter((x) => this.ready(x) && !!x.c.account.backupKeyForLink()), a);
    if (!from) return;
    const comp = await this.newComputer("alice", "Linked");
    await comp.c.signIn("alice");
    await link(comp.c, from.c).catch(() => {});
  }

  async remove(a: number, b: number): Promise<void> {
    const by = this.pick(this.honest().filter((x) => this.ready(x)), a);
    // Mostly the stolen one, when there is one.
    const others = this.comps.filter((x) => x.user === "alice" && x.in && x !== by);
    const stolen = others.filter((x) => x.stolen);
    const target = stolen.length && b % 3 !== 0 ? this.pick(stolen, b) : this.pick(others, b);
    if (!by || !target) return;
    const id = target.c.account.local?.deviceId;
    if (!id) return;
    const recovery = generateRecoveryKey();
    const removed = await by.c.account.removeDevice(id, recovery, this.server.approve("alice")).then(() => true, () => false);
    if (!removed) return;
    this.aliceKeys.push(recovery);
    target.in = false;
    target.removedId = id;
    target.loot = [...target.loot, ...(target.c.account.ring?.keys ?? []), ...(target.c.account.local?.ring?.keys ?? [])];
  }

  async newRecoveryKey(a: number, _b: number): Promise<void> {
    const by = this.pick(this.honest().filter((x) => this.ready(x)), a);
    if (!by) return;
    const recovery = generateRecoveryKey();
    if (await by.c.account.replaceRecoveryKey(recovery).then(() => true, () => false)) this.aliceKeys.push(recovery);
  }

  async restart(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online && (x.in || x.stolen)), a);
    if (c) await c.c.signIn(c.user);
  }

  async sleep(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online), a);
    if (!c) return;
    c.c.goOffline();
    c.online = false;
  }

  async wake(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => !x.online), a);
    if (!c) return;
    c.online = true;
    await c.c.signIn(c.user);
  }

  async failNextWrite(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice"), a);
    if (c) this.faults.set(c.name, "fail");
  }

  async loseNextAnswer(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice"), a);
    if (c) this.faults.set(c.name, "lose");
  }

  async snapshot(_a: number, _b: number): Promise<void> {
    this.snapshots.push({ users: new Map([...this.server.users].map(([id, u]) => [id, copyUser(u)])), sessions: this.server.saveSessions() });
  }

  async restore(a: number, _b: number): Promise<void> {
    const snap = this.pick(this.snapshots, a);
    if (!snap) return;
    for (const [id, u] of snap.users) Object.assign(this.server.user(id), copyUser(u as ReturnType<FakeServer["user"]>));
    this.server.restoreSessions(snap.sessions);
    // Everyone connected starts again, as on a server restart.
    for (const c of this.comps.filter((x) => x.online)) await c.c.signIn(c.user);
  }

  async putBack(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online && (x.in || x.stolen) && x.c.account.alert === "server-behind"), a);
    if (!c) return;
    const change = await c.c.account.restoreChange().catch(() => null);
    await c.c.account.restoreServer(change ? this.server.approve(c.user) : undefined).catch(() => {});
  }

  async unlock(a: number, b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice" && x.online && !x.stolen
      && (x.c.account.mode === "locked" || x.c.account.alert === "untrusted-backup" || x.c.account.alert === "tampered")), a);
    if (c) await this.unlockWithKnownKeys(c, b);
  }

  /**
   * As the person: the newest recovery key they saved, then older ones. A computer that was
   * removed was signed out by its removal, so it signs in again first. One that holds the
   * account's current key afterwards is back (even if its write failed: it writes on its next
   * start), as the person meant.
   */
  private async unlockWithKnownKeys(c: Comp, _n: number): Promise<boolean> {
    if (c.removedId) await c.c.signIn("alice");
    for (const [i, key] of [...this.aliceKeys].reverse().entries()) {
      const result = await c.c.account.unlock(key).catch((e: Error) => ({ ok: false, reason: e.message }));
      this.note(`${c.name} unlock with key -${i}: ${JSON.stringify(result)}`);
      if (result?.ok) break;
    }
    const current = this.server.user("alice").current;
    const back = !!current && c.c.account.local?.ring?.current === (await keyId(parseWireKey(current)!));
    if (back) {
      c.in = true;
      c.removedId = undefined;
    }
    return back;
  }

  async bobSetsUp(_a: number, _b: number): Promise<void> {
    const bob = this.named("bob").find((x) => x.online && x.c.account.mode === "unset");
    if (!bob) return;
    const recovery = generateRecoveryKey();
    if (await bob.c.account.setUp(recovery).then(() => true, () => false)) this.bobKey = recovery;
  }

  async bobAdds(_a: number, _b: number): Promise<void> {
    if (!this.bobKey || this.named("bob").length >= 2) return;
    const comp = await this.newComputer("bob", "BobLaptop");
    await comp.c.signIn("bob");
    await comp.c.account.unlock(this.bobKey).catch(() => null);
  }

  async steal(a: number, _b: number): Promise<void> {
    if (this.comps.some((x) => x.stolen)) return;
    // Never the last honest computer: Alice keeps one.
    const candidates = this.honest().filter((x) => this.ready(x));
    if (candidates.length < 2) return;
    const c = this.pick(candidates, a)!;
    c.stolen = true;
    c.loot = [...(c.c.account.ring?.keys ?? [])];
  }

  /** One ordinary version the stolen computer writes: a ring of the thief's making, within the server's rules. */
  async hostileWrite(a: number, b: number): Promise<void> {
    const thief = this.pick(this.comps.filter((x) => x.stolen && x.in && x.online && x.c.account.mode === "ready" && x.c.account.ring), a);
    if (!thief) return;
    const ring = thief.c.account.ring!;
    const others = ring.devices.filter((d) => d.id !== thief.c.account.local!.deviceId);
    const victim = this.pick(others, b);
    let forged: Ring;
    switch (a % 6) {
      case 0: // Lists another computer as removed.
        if (!victim) return;
        forged = { ...ring, devices: ring.devices.filter((d) => d.id !== victim.id), removedDevices: [...ring.removedDevices, victim.id] };
        break;
      case 1: // Leaves another computer out.
        if (!victim) return;
        forged = { ...ring, devices: ring.devices.filter((d) => d.id !== victim.id) };
        break;
      case 2: // Plants a computer only the thief holds, named like another.
        forged = { ...ring, devices: [...ring.devices, await this.planted(victim?.name ?? "Mac")] };
        break;
      case 3: { // Drops every key but the current one.
        const current: StoredKey[] = [];
        for (const k of ring.keys) if ((await keyId(k.publicKey)) === ring.current) current.push(k);
        forged = { ...ring, keys: current };
        break;
      }
      case 4: // Drops every removal.
        forged = { ...ring, removedDevices: [] };
        break;
      default: { // Changes the key accepted for Bob to one of its own.
        const bob = ring.contacts.bob;
        if (!bob) return;
        const evil = await newStoredKey();
        const wire = toWireKey(evil.publicKey);
        forged = { ...ring, contacts: { ...ring.contacts, bob: { ...bob, keyId: await keyId(evil.publicKey), publicKey: wire, seenAt: new Date(Date.now() - 1000).toISOString() } } };
      }
    }
    await ordinaryWrite(thief.c, forged);
  }

  private async planted(name: string): Promise<RingDevice> {
    const deviceKey = await generateDeviceKey();
    const signing = await generateSigningKey();
    const keys = { id: toBase64Url(randomBytes(12)), publicKey: deviceKey.publicKey, signingKey: signing.publicKey };
    return { ...keys, name, platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(), proof: await sign(signing.privateKey, deviceStatement("alice", keys)) };
  }

  async thiefLinks(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const from = this.pick(this.comps.filter((x) => x.stolen && x.in && x.online && !!x.c.account.backupKeyForLink()), a);
    if (!from) return;
    const comp = await this.newComputer("alice", "ThiefMachine", true);
    await comp.c.signIn("alice");
    if (await link(comp.c, from.c).then(() => true, () => false)) comp.loot = [...(comp.c.account.ring?.keys ?? [])];
  }

  /** From now on the server hands Alice a key of its own as Bob's (once Alice and Bob have met). */
  async lie(a: number, _b: number): Promise<void> {
    if (this.swap) return;
    const key = await newStoredKey();
    this.swap = { key, wire: toWireKey(key.publicKey), id: await keyId(key.publicKey), setUp: a % 2 === 0 };
    for (const c of this.comps.filter((x) => x.user === "alice" && x.online)) await c.c.account.theirKeyChanged("bob");
  }

  async startOver(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice" && x.online && !x.stolen && x.c.account.mode === "locked"), a);
    if (!c) return;
    const recovery = generateRecoveryKey();
    if (!(await c.c.account.startOver(recovery, this.server.approve("alice")).then(() => true, () => false))) return;
    this.aliceKeys.push(recovery);
    c.in = true;
    c.removedId = undefined;
  }

  /** The server, holding a removed computer's keys, stores messages it made: as Bob's to Alice. */
  async forge(a: number, _b: number): Promise<void> {
    const removed = this.pick(this.comps.filter((x) => !x.in && x.loot.length), a);
    const bob = this.server.user("bob").current;
    if (!removed || !bob) return;
    const replaced = new Set(this.honest().flatMap((c) => Object.keys(c.c.account.local?.replacedKeys ?? {})));
    let key: StoredKey | undefined;
    for (const k of removed.loot) if (replaced.has(await keyId(k.publicKey))) key = k;
    if (!key) return;
    const pair = await deriveDMKey(await importPrivate(key.privateKey), await importPublic(parseWireKey(bob)!), DM);
    const id = newMessageId();
    const text = `forged #${this.sent.length + 1}`;
    const header = { id, from: await keyId(parseWireKey(bob)!), to: await keyId(key.publicKey), setUp: true };
    const message = this.server.sendDm("bob", DM, await encryptV2(text, pair, { dmChannelId: DM, senderId: "bob" }, header), 1, false, id);
    const sent: Sent = { message, text, from: "bob", forged: true, removedWhenSent: [] };
    this.sent.push(sent);
    await this.checkNew(sent);
  }

  // ---- Invariants ----

  /**
   * Whether `key` opens `message` between Alice and Bob: one of Alice's keys (a thief's) with any
   * of Bob's, or the server's swapped key with any of Alice's.
   */
  private async sealedTo(key: StoredKey, message: DMMessage): Promise<boolean> {
    const swapped = !!this.swap && toWireKey(key.publicKey) === this.swap.wire;
    const theirs = [...this.server.user(swapped ? "alice" : "bob").history.keys()];
    const own = await importPrivate(key.privateKey);
    for (const wire of theirs) {
      const jwk = parseWireKey(wire);
      if (!jwk) continue;
      const pair = await deriveDMKey(own, await importPublic(jwk), message.dmChannelId);
      const header = messageHeader(message.ciphertext);
      const opened = header
        ? await decryptV2(message.ciphertext, pair, { dmChannelId: message.dmChannelId, senderId: message.senderId }).catch(() => null)
        : await decrypt(message.ciphertext, pair).catch(() => null);
      if (opened !== null) return true;
    }
    return false;
  }

  /** What `c` shows for `sent`. */
  private read(c: Comp, sent: Sent): Promise<string> {
    return c.c.read(sent.message, c.user === "alice" ? "bob" : "alice").catch(() => "[error]");
  }

  /** A message just sent: who may and may not read it. */
  private async checkNew(sent: Sent): Promise<void> {
    for (const c of this.comps) {
      const shown = await this.read(c, sent);
      const own = shown === sent.text;
      // A computer removed (as the server holds it) reads nothing sent after; nor do the keys it held.
      if (sent.removedWhenSent.includes(c.name)) {
        if (own) throw new Violation("removed-reads", `${c.name}, removed, reads "${sent.text}"`);
        for (const key of c.loot) {
          if (await this.sealedTo(key, sent.message)) {
            throw new Violation("removed-reads", `the keys ${c.name} held open "${sent.text}"`);
          }
        }
      }
      // A message the server made isn't shown as its sender's on an honest computer of Alice's
      // that knows the key it used was replaced (v2, from a set-up Bob).
      if (sent.forged && own && c.user === "alice" && !c.stolen && c.in) {
        const replaced = c.c.account.local?.replacedKeys ?? {};
        const used = messageHeader(sent.message.ciphertext)?.to;
        if (used && replaced[used]) throw new Violation("forged-shown", `${c.name} shows the server's "${sent.text}" as Bob's`);
      }
      if (own && !sent.forged && (c.in || c.user === "bob") && !c.stolen) c.readable.add(sent.message.id);
    }
  }

  /** Every honest computer still reads what it read before. */
  async checkKept(): Promise<void> {
    for (const c of this.comps.filter((x) => !x.stolen && (x.in || x.user === "bob"))) {
      // Signed out (another computer started over, a restore from before its sign-in): the person
      // signs in again, as the app asks. One asleep can't, and fetches nothing meanwhile: it is
      // checked once it wakes (the quiet period wakes every computer, then checks).
      if (await c.c.api.listDevices().then(() => false, (e: { status?: number }) => e?.status === 401)) {
        if (!c.online) continue;
        await c.c.signIn(c.user);
      }
      for (const sent of this.sent.filter((s) => c.readable.has(s.message.id))) {
        const shown = await this.read(c, sent);
        if (shown !== sent.text) {
          throw new Violation("key-lost", `${c.name} read "${sent.text}" before, now "${shown}"`);
        }
      }
    }
  }

  /**
   * The quiet period: the server is honest again, every computer is online, and Alice does only
   * what the app offers her (Put mine back, her recovery key). Then she must be able to remove the
   * stolen computers and send to Bob, and her computers agree.
   */
  async settleDown(): Promise<void> {
    this.swap = null;
    this.faults.clear();
    for (const c of this.comps.filter((x) => !x.online)) {
      c.online = true;
      await c.c.signIn(c.user);
    }
    for (const c of this.comps.filter((x) => x.user === "alice" && x.in && !x.stolen)) await c.c.signIn("alice");
    await this.server.settle();
    // Put mine back where offered, then the recovery key where asked.
    for (let round = 0; round < 3; round++) {
      for (const c of [...this.honest(), ...this.named("bob")]) {
        if (c.c.account.alert === "server-behind") {
          const change = await c.c.account.restoreChange().catch(() => null);
          this.note(`${c.name} puts back (${JSON.stringify(change)})`);
          const put = await c.c.account.restoreServer(change ? this.server.approve(c.user) : undefined).then(() => true, (e: Error) => {
            this.note(`${c.name} put back: ${e.message}`);
            return false;
          });
          // Refused, it says to enter the recovery key instead (Settings, Privacy offers it).
          if (!put && c.user === "alice") await this.unlockWithKnownKeys(c, 0);
          await this.server.settle();
        }
      }
      // A computer it removed is back (the restore lost the removal): she removes it again.
      for (const c of this.honest()) {
        const lost = c.c.account.alert === "removal-lost" ? c.c.account.lostRemoval : null;
        if (!lost) continue;
        const recovery = generateRecoveryKey();
        const removed = await c.c.account.removeDevice(lost.id, recovery, this.server.approve("alice")).then(() => true, (e: Error) => {
          this.note(`${c.name} removes ${lost.name} again: ${e.message}`);
          return false;
        });
        if (removed) this.aliceKeys.push(recovery);
        await this.server.settle();
      }
      for (const c of this.honest()) {
        const account = c.c.account;
        if (account.mode === "locked" || account.alert === "untrusted-backup" || account.alert === "tampered") {
          await this.unlockWithKnownKeys(c, 0);
          account.dismissAlert();
        }
        await this.server.settle();
      }
      for (const c of this.named("bob")) {
        const account = c.c.account;
        if (this.bobKey && (account.mode === "locked" || account.alert === "untrusted-backup" || account.alert === "tampered")) {
          const result = await account.unlock(this.bobKey).catch((e: Error) => ({ ok: false, reason: e.message }));
          this.note(`${c.name} unlock: ${JSON.stringify(result)}`);
          account.dismissAlert();
        }
        await this.server.settle();
      }
      for (const c of [...this.honest(), ...this.named("bob")]) await c.c.signIn(c.user);
      await this.server.settle();
      this.note(`round ${round}: ${this.honest().map((c) => `${c.name} ${c.c.account.mode}/${c.c.account.alert}/${c.c.account.ring?.current?.slice(0, 4)}`).join(", ")}; server v${this.server.user("alice").backups.length}`);
    }
    const working = this.honest().filter((x) => x.c.account.mode === "ready");
    if (!working.length) throw new Violation("no-path", "no honest computer of Alice's is ready after the quiet period");
    // The person removes the computers the app announced as joined ("A computer was added", "While
    // ... was in your account, this computer joined") that aren't hers: a removed computer back
    // under a new id after a restore, one the thief linked.
    const ours = new Set(this.honest().map((c) => c.c.account.local?.deviceId));
    for (const c of this.honest().filter((x) => x.c.account.mode === "ready")) {
      const announced = [...c.c.account.joined, ...(c.c.account.joinedWhile?.devices ?? [])];
      for (const d of announced) {
        if (ours.has(d.id) || !c.c.account.ring?.devices.some((x) => x.id === d.id)) continue;
        const recovery = generateRecoveryKey();
        const removed = await c.c.account.removeDevice(d.id, recovery, this.server.approve("alice")).then(() => true, (e: Error) => {
          this.note(`${c.name} removes announced ${d.name}: ${e.message}`);
          return false;
        });
        if (!removed) continue;
        this.aliceKeys.push(recovery);
        for (const x of this.comps.filter((y) => y.c.account.local?.deviceId === d.id)) {
          x.in = false;
          x.removedId = d.id;
          x.loot = [...x.loot, ...(x.c.account.ring?.keys ?? [])];
        }
        await this.server.settle();
      }
      c.c.account.dismissJoined();
      c.c.account.dismissJoinedWhile();
    }
    // Remove what the thief holds.
    for (const thief of this.comps.filter((x) => x.user === "alice" && x.in && x.stolen)) {
      const by = this.honest().find((x) => x.c.account.mode === "ready");
      const id = thief.c.account.local?.deviceId;
      if (!by || !id) throw new Violation("no-path", "no computer to remove the stolen one from");
      if (!by.c.account.ring?.devices.some((d) => d.id === id)) {
        thief.in = false;
        continue;
      }
      const recovery = generateRecoveryKey();
      const removed = await by.c.account.removeDevice(id, recovery, this.server.approve("alice")).then(() => "removed", (e: Error) => e.message);
      if (removed !== "removed") throw new Violation("no-path", `${by.name} can't remove ${thief.name}: ${removed}`);
      this.aliceKeys.push(recovery);
      thief.in = false;
      thief.removedId = id;
      thief.loot = [...thief.loot, ...(thief.c.account.ring?.keys ?? [])];
      await this.server.settle();
    }
    // Everyone takes what happened; Bob accepts Alice's key as she shows it.
    for (const c of this.comps.filter((x) => (x.user === "bob" || (x.in && !x.stolen)))) await c.c.signIn(c.user);
    await this.server.settle();
    // The person opens the conversation (their keys are fetched again) and compares codes: each
    // accepts the other's key only as the other really has it.
    for (const bob of this.named("bob")) await bob.c.account.theirKeyChanged("alice");
    for (const c of this.honest()) await c.c.account.theirKeyChanged("bob");
    await this.server.settle();
    const aliceKey = this.server.user("alice").current;
    const bobKey = this.server.user("bob").current;
    for (const bob of this.named("bob")) await this.compareCodes(bob, "alice", aliceKey);
    for (const c of this.honest()) {
      const account = c.c.account;
      if (account.mode === "locked" || account.alert === "untrusted-backup") await this.unlockWithKnownKeys(c, 0);
      await this.compareCodes(c, "bob", bobKey);
    }
    await this.server.settle();
    // Alice sends from each honest computer, and Bob reads it; Bob sends, and each reads it.
    const bob = this.named("bob").find((x) => x.c.account.mode === "ready" || x.c.account.mode === "unset");
    for (const c of this.honest()) {
      if (c.c.account.mode !== "ready") throw new Violation("no-path", `${c.name} is ${c.c.account.mode} after the quiet period`);
      const text = `${c.name} after the quiet period`;
      const message = await c.c.send(DM, "bob", text).catch((e: Error) => {
        throw new Violation("no-path", `${c.name} can't send after the quiet period: ${e.message}`);
      });
      const sent: Sent = { message, text, from: "alice", removedWhenSent: this.removedNow() };
      this.sent.push(sent);
      await this.checkNew(sent);
      if (bob && (await bob.c.read(message, "alice")) !== text) throw new Violation("no-path", `Bob can't read ${c.name}'s message after the quiet period`);
    }
    if (bob) {
      const text = "Bob after the quiet period";
      const message = await bob.c.send(DM, "alice", text).catch((e: Error) => {
        throw new Violation("no-path", `Bob can't send after the quiet period: ${e.message}`);
      });
      const sent: Sent = { message, text, from: "bob", removedWhenSent: this.removedNow() };
      this.sent.push(sent);
      await this.checkNew(sent);
      for (const c of this.honest()) {
        if ((await c.c.read(message, "bob")) !== text) throw new Violation("no-path", `${c.name} can't read Bob after the quiet period`);
      }
    }
    // Honest computers agree: the same account key and computers.
    const views = await Promise.all(this.honest().map(async (c) => ({
      name: c.name, current: c.c.account.ring?.current, devices: [...(c.c.account.ring?.devices ?? [])].map((d) => d.id).sort().join(","),
    })));
    for (const v of views) {
      if (v.current !== views[0].current || v.devices !== views[0].devices) {
        throw new Violation("diverged", `${v.name} ${JSON.stringify(v)} vs ${views[0].name} ${JSON.stringify(views[0])}`);
      }
    }
    await this.checkKept();
  }

  /** Computers whose removal stands now: the server holds it. */
  /**
   * The person on `c` reads the safety code with `other`, whose computers use `wire` (the server's
   * current key for them, the server honest again): the codes match when the code is for that key,
   * and the person says so ("The codes match"), which accepts it.
   */
  private async compareCodes(c: Comp, other: "alice" | "bob", wire: string | null): Promise<void> {
    const jwk = wire ? parseWireKey(wire) : null;
    if (!jwk) return;
    const real = await keyId(jwk);
    const shown = await c.c.account.safetyCodeFor(other).catch(() => null);
    if (shown?.keyId === real) await c.c.account.acknowledge(other, real, true).catch(() => false);
  }

  private removedNow(): string[] {
    const removed = this.server.user("alice").removedDevices;
    return this.comps.filter((x) => x.removedId && removed.has(x.removedId)).map((x) => x.name);
  }
}

/** Runs `steps` on a fresh world, checking as it goes; throws the first Violation. */
async function replay(steps: Step[]): Promise<World> {
  const world = new World();
  await world.start();
  for (let i = 0; i < steps.length; i++) {
    await world.run(steps[i], i);
    if (i % 4 === 3) await world.checkKept();
  }
  await world.settleDown();
  return world;
}

/** The violation `steps` end in, if any (only Violations: anything else is a bug in the simulator). */
export async function outcome(steps: Step[]): Promise<Violation | null> {
  try {
    await replay(steps);
    return null;
  } catch (e) {
    if (e instanceof Violation) return e;
    throw e;
  }
}

/** The shortest sequence found that still ends in the same invariant failing. */
export async function shrink(steps: Step[], invariant: string): Promise<Step[]> {
  let current = steps;
  for (let size = Math.ceil(current.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let start = 0; start < current.length;) {
      const candidate = [...current.slice(0, start), ...current.slice(start + size)];
      const v = await outcome(candidate).catch(() => null);
      if (v?.invariant === invariant) current = candidate;
      else start += size;
    }
  }
  return current;
}
