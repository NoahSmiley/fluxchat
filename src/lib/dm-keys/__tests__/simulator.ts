// A randomized scenario simulator over the real client code (DMKeyAccount) and the fake server
// (fake-server.ts): sequences of real operations by Alice's computers (two to four) and Bob's (one
// or two), a stolen computer of Alice's that writes hostile versions within the server's rules,
// failed and lost writes, restores of the server's database to an earlier snapshot, and a server
// that lies about Bob's key. Invariants are checked after every step, and the sequence ends with a
// quiet period in which Alice does only what the app offers her (docs/E2EE.md). A sequence is a
// list of steps drawn from a seed, so a failure replays; shrink() cuts it to a minimal one.
//
// The account's secret is the vault key her password opens (docs/E2EE.md, "The password"), which
// replaced 0.7's recovery key. The ops keep their names so that seeds and reproductions replay:
// addByKey and addByLink are a new computer signing in with the password (linking is gone),
// newRecoveryKey is her password reset by email, or changed (the vault dropped, its epoch moved on;
// every computer holding her keys learns of it and asks for the new password, which moves them to
// a new vault), thiefLinks is the stolen computer handing a computer of the thief's its backup key,
// and every removal and start over makes a new vault key, which replaces the vault Athion holds
// when she confirms (a compare and swap) before the change seals the new backup key with it.
// Reproductions found under the recovery key keep their comments, which say what happened then.
// Notes to yourself (NOTES_WEIGHTS, with `notes`): Alice's notes to herself, in the DM whose two
// people are both her, are held to the same invariants as messages, plus their own: nobody else's
// key opens one, and none the server makes is shown with a key of its own or one known replaced.
import type { DMMessage } from "@/types/shared.js";
import type { PublicKeyHistory } from "@/lib/api/dmKeys.js";
import { decrypt, decryptV2, deriveDMKey, messageHeader, newMessageId, encryptV2 } from "@/lib/crypto.js";
import { RejoinNeeded, type DMKeyAccount, type DMKeysApi, type UnlockResult } from "../account.js";
import { generateDeviceKey, generateSigningKey, importPrivate, importPublic, keyId, parseWireKey, randomBytes, sign, toBase64Url, toWireKey } from "../primitives.js";
import { newVaultKey } from "@/lib/password/vault.js";
import { openBackupKey } from "../vault-key.js";
import { contactStatement, deviceStatement, newStoredKey, storedKeyId, type ContactKey, type Ring, type RingDevice, type StoredKey } from "../ring.js";
import { Computer, joinWithBackupKey } from "./computers.js";
import { FakeServer } from "./fake-server.js";
import { ordinaryWrite } from "./hostile.js";

const DM = "dm-ab";
/** Alice's notes to herself: the DM whose two people are both her. */
const NOTES = "dm-aa";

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
/**
 * Review 6's runs (`extended`): the original steps, plus a computer reinstalled (its data cleared,
 * then unlocked by the person), two of the person's operations at once, Bob removing one of his
 * computers, and either person accepting the other's key change as the notice offers; and since
 * review 8, the server handing a computer of hers a vault she replaced (oldVault).
 */
export const EXTENDED_WEIGHTS = {
  ...WEIGHTS, reinstall: 3, race: 4, bobRemoves: 2, aliceAccepts: 2, bobAccepts: 3, forgeSwap: 2, oldVault: 2, plantKey: 3, forgePlanted: 4,
} as const;
/**
 * Notes to yourself (docs/E2EE.md, "Notes to yourself"), on top of the extended runs: Alice writes
 * notes from her computers, alone or while another of her operations lands (a rotation, a removal,
 * a restore's Put mine back...), and the server stores notes of its own making as hers (with a key
 * of its own, or one a removed or stolen computer held). Run with `notes` (SimOptions).
 */
export const NOTES_WEIGHTS = { ...EXTENDED_WEIGHTS, aliceNotes: 8, raceNotes: 4, forgeNote: 2 } as const;
type OpName = keyof typeof NOTES_WEIGHTS;
export interface Step {
  op: OpName;
  a: number;
  b: number;
}

/**
 * What else review 6's runs check (`extended`): a message the app sends without an error is one
 * the real server stores (ws/handler/dm.rs drops a set-up account's DMs from a session that isn't
 * one of the computers its latest version seals); with no hostile version written, no computer
 * says its backup was tampered with; and no step makes the person's computers write more versions
 * than the real server takes in a minute.
 */
export interface SimOptions {
  extended?: boolean;
  /** Extended invariants not to check (to look past a class already found). */
  ignore?: string[];
  /** Notes to yourself too: the quiet period ends with a note from each of Alice's computers, read on all. */
  notes?: boolean;
}

/** `length` steps drawn from `seed`. */
export function generate(seed: number, length: number, weights: Record<string, number> = WEIGHTS): Step[] {
  const rnd = prng(seed);
  const names = Object.keys(weights) as OpName[];
  const total = names.reduce((sum, n) => sum + weights[n], 0);
  const steps: Step[] = [];
  for (let i = 0; i < length; i++) {
    let r = rnd() * total;
    let op = names[0];
    for (const n of names) {
      r -= weights[n];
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
  /** The person accepted, from a notice, the key the server swapped in for Bob: sealing to it is theirs to answer for. */
  acceptedSwap?: boolean;
  /** It knew, when the server started lying, that Bob set up under his own key. */
  knewBobBeforeLie?: boolean;
  /** The step it was made at, and the last step it was reinstalled at (extended runs). */
  madeAt?: number;
  reinstalledAt?: number;
  /**
   * The vault epoch her password was last entered at here, as the app keeps it
   * (src/lib/password/epoch.ts): behind Athion's, a computer holding her keys asks for the new
   * password. A reinstall forgets it.
   */
  seenEpoch?: number;
  /**
   * The step it last came into the account at (unlocked, or started over): one made before another
   * computer joined but locked until after (a reset by email no computer had moved yet) wasn't
   * there to see it join. Alice's first two were there from the start.
   */
  joinedAt?: number;
}

interface Sent {
  message: DMMessage;
  text: string;
  from: "alice" | "bob";
  /** Made by a lying server, not by its sender: no honest computer may show it as theirs. */
  forged?: boolean;
  /** Computers whose removal stood (the server had it) when it was sent: they must not read it. */
  removedWhenSent: string[];
  /** Alice's account key as the server named it when the send began (a rotation may land meanwhile). */
  aliceKey?: string | null;
  /** A note of Alice's to herself: only her account's computers read it. */
  note?: boolean;
  /** A forged note: the id of the key it was made with, or "own" for a key of the server's own. */
  forgedWith?: string;
}

interface Snapshot {
  users: Map<string, unknown>;
  sessions: ReturnType<FakeServer["saveSessions"]>;
  /** The DMs stored then (extended runs: a restore loses the ones stored since). */
  messages?: number;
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
  /**
   * The vault keys Athion has held for Alice, newest last: her password opens only the newest (a
   * reset by email replaces it). Every computer gets it only from the password, never stores it.
   */
  readonly aliceKeys: string[] = [];
  /** How many times her vault was dropped (a password reset or changed): Athion's epoch. */
  aliceEpoch = 0;
  /** Her account keys as they were at each password change or reset, by id: what the old password could have taken. */
  private readonly passwordLoot = new Map<string, StoredKey>();
  /** The epoch each of her vault keys was made at (a key change's keeps the epoch). */
  private readonly vaultEpochs = new Map<string, number>();
  /**
   * How many messages were sent when a reset by email found no honest computer holding Alice's
   * keys (none to ask for the new password and move them to the new vault): what was sent before
   * may be lost for good (the risk the person accepted), and only that.
   */
  lostBefore = 0;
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
  /** Extended runs: a version of the thief's making was written (a tamper alert is then expected). */
  private hostile = false;
  /** Each computer's session, as the server knows it (the session's api, under the proxy here). */
  private readonly inner = new WeakMap<object, DMKeysApi>();

  constructor(readonly options: SimOptions = {}) {
    // Extended runs keep the versions the real server keeps (each computer's newest too).
    this.server.realPrune = !!options.extended;
    this.server.dm(DM, "alice", "bob");
    this.server.dm(NOTES, "alice", "alice");
    const honest = this.server.apiFor.bind(this.server);
    this.server.apiFor = (userId: string) => {
      const owner = this.signingIn ?? "";
      this.signingIn = null;
      const api = honest(userId);
      const proxy = this.proxied(api, owner, userId);
      this.inner.set(proxy, api);
      return proxy;
    };
  }

  /**
   * Whether the real server stores what `c` sends now (ws/handler/dm.rs send_dm): once the account
   * set up, only from a session that said it is a computer the latest version seals.
   */
  private realServerStores(c: Comp): boolean {
    const backups = this.server.user(c.user).backups;
    const latest = backups[backups.length - 1];
    if (!latest) return true;
    const api = this.inner.get(c.c.api);
    const device = api ? this.server.boundDevice(api) : undefined;
    return !!device && !!latest.deviceKeys[device];
  }

  private proxied(api: DMKeysApi, owner: string, userId: string): DMKeysApi {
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
  }

  // ---- Approvals ----

  /**
   * The approval for removing computer `id` from `by`: in extended runs, for exactly the change the
   * app's dialog names (src/stores/crypto.ts approve: the computer, and the new key it made), as
   * the real server binds a grant; else one for any change, as the runs before review 6 had it.
   */
  private async removalGrant(by: Comp, id: string): Promise<string> {
    if (!this.options.extended) return this.server.approve(by.user);
    return this.server.approve(by.user, { action: "remove", deviceId: id, keyId: await by.c.account.prepareKeyChange() });
  }

  /** The approval for starting over on `c` (as removalGrant). */
  private async startOverGrant(c: Comp): Promise<string> {
    if (!this.options.extended) return this.server.approve(c.user);
    return this.server.approve(c.user, { action: "start-over", keyId: await c.c.account.prepareKeyChange() });
  }

  /** The approval for a new account key on `c`, every computer kept (as removalGrant). */
  private async rotateGrant(c: Comp): Promise<string> {
    if (!this.options.extended) return this.server.approve(c.user);
    return this.server.approve(c.user, { action: "rotate", keyId: await c.c.account.prepareKeyChange() });
  }

  /** The approval Put mine back asks for (restoreChange's), if any (as removalGrant). */
  private putBackGrant(c: Comp, change: Awaited<ReturnType<DMKeyAccount["restoreChange"]>>): string | undefined {
    if (!change) return undefined;
    return this.options.extended ? this.server.approve(c.user, change) : this.server.approve(c.user);
  }

  // ---- Who can do what ----

  private named(user: "alice" | "bob") {
    return this.comps.filter((x) => x.user === user);
  }

  /** Bob's computers still in his account (all of them, unless he removed one). */
  private bobs(): Comp[] {
    return this.comps.filter((x) => x.user === "bob" && x.in);
  }

  /** Alice's honest computers still in the account. */
  honest(): Comp[] {
    return this.comps.filter((x) => x.user === "alice" && x.in && !x.stolen);
  }

  private pick<T>(list: T[], n: number): T | null {
    return list.length ? list[n % list.length] : null;
  }

  /** A new computer, signed in; it joins the world once it has an account (steps may run at once). */
  private async newComputer(user: "alice" | "bob", label: string, stolen = false): Promise<Comp> {
    const name = `${label}-${++this.counter}`;
    const comp: Comp = { name, user, c: new SimComputer(this.server, name, this), in: true, online: true, stolen, loot: [], readable: new Set(), madeAt: this.stepIndex };
    await comp.c.signIn(user);
    this.comps.push(comp);
    return comp;
  }

  // ---- Setting the scene ----

  /** Alice with a Mac (set up) and a laptop (by her password); Bob with one computer, not set up. */
  async start(): Promise<void> {
    const mac = await this.newComputer("alice", "Mac");
    const vault = newVaultKey();
    await mac.c.account.setUp(vault);
    this.putVault(vault);
    const laptop = await this.newComputer("alice", "Laptop");
    await laptop.c.account.unlock(vault);
    await this.newComputer("bob", "BobPC");
    await this.server.settle();
    // They have met: each has the other's key.
    await this.aliceSends(0, 0);
    await this.bobSends(0, 0);
    this.noteFirstSightings();
  }

  // ---- Steps ----

  /** The step running now (extended runs: what joined or was reinstalled when). */
  private stepIndex = -1;

  async run(step: Step, index: number): Promise<void> {
    this.stepIndex = index;
    this.log.push(`${index}: ${step.op}(${step.a}, ${step.b})`);
    const calls = this.server.calls.length;
    await this[step.op](step.a, step.b);
    await this.server.settle();
    this.noteFirstSightings();
    if (this.options.extended) this.checkQuiet(step.op, this.server.calls.slice(calls));
  }

  /**
   * Extended runs, after every step: with no version of the thief's making written, no computer
   * says its backup was tampered with (the alert sends the person to remove computers); and the
   * person's computers wrote no more versions in one step than the real server takes in a minute
   * (30, refused ones counting against the session after 20).
   */
  private checkQuiet(after: string, calls: string[]): void {
    if (!this.hostile && !this.options.ignore?.includes("false-alarm")) {
      for (const c of this.comps.filter((x) => !x.stolen && (x.in || x.user === "bob"))) {
        if (c.c.account.alert === "tampered") {
          throw new Violation("false-alarm", `${c.name} says its key backup was tampered with after ${after}, though nothing hostile was written`);
        }
      }
    }
    for (const user of ["alice", "bob"]) {
      const writes = calls.filter((x) => x === `${user}:putKeyBackup`).length;
      if (writes > 20) throw new Violation("write-storm", `${user}'s computers tried ${writes} backup writes in one ${after}`);
    }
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
    const from = this.pick(this.named("bob").filter((x) => x.in && (this.ready(x) || (x.online && x.c.account.mode === "unset"))), a);
    if (from) await this.send(from, "alice");
  }

  /** Alice writes a note to herself from one of her computers that is ready. */
  async aliceNotes(a: number, _b: number): Promise<void> {
    const from = this.pick(this.honest().filter((x) => this.ready(x)), a);
    if (from) await this.send(from, "alice");
  }

  /**
   * A note of hers while another operation lands (a rotation, a removal, a computer joining, a start
   * over elsewhere, a thief's write...). Not a restart, reinstall or restore: those start the app
   * again, which doesn't run beside the one writing.
   */
  async raceNotes(a: number, b: number): Promise<void> {
    const ops = ["newRecoveryKey", "remove", "addByKey", "unlock", "putBack", "startOver", "aliceNotes", "hostileWrite", "oldVault", "thiefLinks"] as const;
    const other = ops[b % ops.length];
    this.log.push(`   race: aliceNotes | ${other}`);
    await Promise.all([this.aliceNotes(a, b), this[other](b, a)]);
  }

  private async send(from: Comp, to: "alice" | "bob"): Promise<void> {
    const note = to === from.user;
    const text = `${from.name} ${note ? "note " : ""}#${this.sent.length + 1}`;
    const kept = to === "bob" ? this.contactOf(from, "bob") : undefined;
    // Took the server's key at first sight (it met Bob through the lie) and still seals to it.
    const fooled = (!!this.swap && from.firstBobKey === this.swap.id && kept?.keyId === this.swap.id) || !!from.acceptedSwap;
    const knewSetUp = !!kept?.setUp && !fooled;
    const aliceKey = this.server.user("alice").current;
    let message: DMMessage;
    try {
      message = await from.c.send(note ? NOTES : DM, to, text);
    } catch {
      return; // Held, out of date, locked, a note under a key the server has moved on from: nothing is sent, as the app says.
    }
    // The app took it without a word; the real server drops it unless the session is one of the
    // computers the latest version seals: it is gone, and nobody was told.
    if (this.options.extended && !this.options.ignore?.includes("send-dropped") && !this.realServerStores(from)) {
      throw new Violation("send-dropped", `${from.name} (${from.c.account.mode}, alert ${from.c.account.alert}) sent "${text}" without an error; the real server drops it`);
    }
    const sent: Sent = { message, text, from: from.user, removedWhenSent: this.removedNow(), aliceKey, ...(note && { note }) };
    this.sent.push(sent);
    // A set-up Bob, known as such here, never gets a message sealed to a key the server swapped in
    // (unless the person accepted it here, perhaps while this was being sent: a race).
    if (knewSetUp && !from.acceptedSwap && this.swap && (await this.sealedTo(this.swap.key, message))) {
      throw new Violation("sealed-to-swapped-key", `${from.name} knew Bob set up, yet sealed "${text}" to the server's key`);
    }
    // Nor to a key a stolen computer wrote into the backup as Bob's: the thief holds it.
    if (this.options.extended && to === "bob" && from.user === "alice") {
      for (const evil of this.plantedKeys) {
        if (await this.sealedWith(evil, "alice", message)) throw new Violation("sealed-to-planted-key", `${from.name} sealed "${text}" to a key the thief planted as Bob's`);
      }
    }
    await this.checkNew(sent);
  }

  /** Keys a stolen computer wrote into versions as Bob's (it holds their private halves). */
  private readonly plantedKeys: StoredKey[] = [];

  /** Whether `key`, paired with any key of `with`'s history, opens `message`. */
  private async sealedWith(key: StoredKey, user: "alice" | "bob", message: DMMessage): Promise<boolean> {
    const own = await importPrivate(key.privateKey);
    for (const wire of this.server.user(user).history.keys()) {
      const jwk = parseWireKey(wire);
      if (!jwk) continue;
      const pair = await deriveDMKey(own, await importPublic(jwk), message.dmChannelId);
      const opened = messageHeader(message.ciphertext)
        ? await decryptV2(message.ciphertext, pair, { dmChannelId: message.dmChannelId, senderId: message.senderId }).catch(() => null)
        : await decrypt(message.ciphertext, pair).catch(() => null);
      if (opened !== null) return true;
    }
    return false;
  }

  /** What `c` keeps for `userId` (the accepted key, whether they set up). */
  private contactOf(c: Comp, userId: string) {
    const local = c.c.account.local;
    return local?.contacts[userId] ?? c.c.account.ring?.contacts[userId] ?? local?.ring?.contacts[userId];
  }

  async addByKey(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const comp = await this.newComputer("alice", "PC");
    await this.unlockWithKnownKeys(comp, a);
  }

  /** Another new computer signed in with the password (linking with codes is gone: review 6's op name kept). */
  async addByLink(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const comp = await this.newComputer("alice", "Linked");
    await this.unlockWithKnownKeys(comp, a);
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
    if (await this.keyChange(by, () => this.removalGrant(by, id), (grant) => by.c.account.removeDevice(id, grant))) return;
    target.in = false;
    target.removedId = id;
    target.loot = [...target.loot, ...(target.c.account.ring?.keys ?? []), ...(target.c.account.local?.ring?.keys ?? [])];
  }

  /**
   * Alice resets her password by email (the op keeps review 6's name, the slot of the recovery key
   * that is gone): Athion drops her vault and moves its epoch on, and the next password she enters
   * makes a new one. Every computer that holds her keys learns of it from the epoch (through the
   * server, on each start, reconnect and every ten minutes) and asks for the new password, which
   * moves them to the new vault (anchor): asleep, it asks once it wakes, and before she can
   * reinstall it. She may enter it at once on a computer she is at (`b` even), or later. With no
   * honest computer holding her keys, what was sent before may be lost (lostBefore).
   */
  async newRecoveryKey(a: number, b: number): Promise<void> {
    // Whoever had the old password could have taken the account's keys with it (a session that
    // opened the vault and the backup): what they hold is noted, and once a computer of hers gives
    // the account a new key, nothing sent opens with them (review 8, R8-2; checkNew).
    for (const c of this.honest()) {
      for (const key of c.c.account.ring?.keys ?? []) {
        const id = await storedKeyId(key);
        if (!this.passwordLoot.has(id)) this.passwordLoot.set(id, key);
      }
    }
    this.aliceEpoch++;
    this.putVault(newVaultKey());
    if (!this.honest().some((x) => x.c.account.mode === "ready")) {
      this.lostBefore = this.sent.length;
      return;
    }
    if (b % 2 !== 0) return;
    const by = this.pick(this.honest().filter((x) => this.ready(x)), a);
    if (by) await this.answer(by);
  }

  /** Asks for her new password: holds her keys, and the password was reset or changed since it was entered here. */
  private asks(c: Comp): boolean {
    return c.user === "alice" && c.in && !c.stolen && c.c.account.mode === "ready" && (c.seenEpoch ?? 0) < this.aliceEpoch;
  }

  /** Her password was entered on `c` at `vault`, and what it did with it worked (the app keeps the epoch). */
  private entered(c: Comp, vault: string): void {
    const at = this.vaultEpochs.get(vault) ?? 0;
    if (c.c.account.mode === "ready" && at > (c.seenEpoch ?? 0)) c.seenEpoch = at;
  }

  /** Athion holds `vault` for her now, at the current epoch. */
  private putVault(vault: string): void {
    this.aliceKeys.push(vault);
    this.vaultEpochs.set(vault, this.aliceEpoch);
  }

  /**
   * A key change on `c`, confirmed with her password as the app makes it (src/stores/crypto.ts
   * changeKeys): the change, sealed with its new vault key (prepareKeyChange), and then that key put
   * in the vault in place of the one she confirmed against; if another change replaced that
   * meanwhile, only while this change is the newest. A change that fails leaves the vault as it
   * was, and so does one that sealed nothing with the new key (a rejoin that joined without the
   * rotation answers null). Null when it was made, else what went wrong.
   */
  private async keyChange(c: Comp, grant: () => Promise<string>, run: (grant: string) => Promise<string | null>): Promise<string | null> {
    await c.c.account.prepareKeyChange();
    const next = c.c.account.preparedVaultKey!;
    const [read, approval] = await this.confirmed(grant());
    let sealed: string | null = null;
    const failed = await run(approval).then((s) => {
      sealed = s;
      return null;
    }, (e: Error) => e.message);
    if (failed) return failed;
    if (!(sealed as string | null)) {
      if (c.user === "alice") this.entered(c, read);
      return null;
    }
    if (c.user === "bob") {
      this.bobKey = next;
    } else if (this.vault() === read || (await c.c.account.sealedWith(next).catch(() => false))) {
      if (this.vault() !== next) this.putVault(next);
      this.entered(c, next);
    }
    return null;
  }

  /**
   * Flow D on a ready computer of hers, given `vault` (what the server hands over with her
   * password): src/stores/crypto.ts finishKeys. A newer version it couldn't trust that the vault
   * opens is taken in; where the vault seals the latest version, a newer one it didn't take in is
   * (anchor); otherwise (the vault dropped by a reset, an old one served again, a change cut short)
   * a new account key and vault key, every computer kept (rotate). Whether it is done.
   */
  private async flowD(c: Comp, vault: string): Promise<boolean> {
    const account = c.c.account;
    if (account.alert === "untrusted-backup") {
      const result = await account.unlock(vault).catch((): UnlockResult => ({ ok: false, reason: "mismatch" }));
      if (result.ok) {
        this.entered(c, vault);
        return true;
      }
      if (result.reason === "stale") return this.rejoin(c, vault);
    }
    if (await account.sealedWith(vault).catch(() => false)) {
      const taken = await account.anchor(vault).then(() => "anchored" as const, (e: unknown) => (e instanceof RejoinNeeded ? ("rejoin" as const) : false));
      if (taken === "rejoin") return this.rejoin(c, vault);
      if (taken) this.entered(c, vault);
      return !!taken;
    }
    return !(await this.keyChange(c, () => this.rotateGrant(c), (grant) => account.rotateKey(grant)));
  }

  /**
   * The app's rejoin (src/stores/crypto.ts): where unlocking with `vault` alone would seal her keys
   * on a line `c` can't vouch for (`stale`), it joins that line by a rotation, approved with her
   * password, sealing with a new vault key. Whether it is done.
   */
  private async rejoin(c: Comp, vault: string): Promise<boolean> {
    const failed = await this.keyChange(c, () => this.rotateGrant(c), (grant) => c.c.account.rejoin(vault, grant));
    this.note(`${c.name} rejoins by a rotation: ${failed ?? "done"}`);
    return !failed;
  }

  /**
   * She enters her new password where a computer asks for it (flow D). In extended runs she tries
   * again once ("Check your connection and try again"). Whether it stopped asking.
   */
  private async answer(c: Comp): Promise<boolean> {
    if (!this.asks(c)) return true;
    if (!c.online) return false;
    const done = (await this.flowD(c, this.vault())) || (this.options.extended && (await this.flowD(c, this.vault())));
    this.note(`${c.name} takes her new password: ${done ? "done" : "failed"}`);
    return !this.asks(c);
  }

  /**
   * Review 8 (R8-1): the server hands one of her computers a vault she replaced (it kept it, or
   * wrote it back with the authKey it saw), and she enters her password there. That old vault key
   * must never seal anything again: the app's flow D gives the account a new key and vault key
   * instead (and the account's anchor refuses it where the computer can tell it is an old one).
   */
  async oldVault(a: number, b: number): Promise<void> {
    const c = this.pick(this.honest().filter((x) => this.ready(x)), a);
    const old = this.pick([...new Set(this.aliceKeys.filter((k) => k !== this.vault()))], b);
    if (!c || !old) return;
    const before = await c.c.account.sealedWith(old).catch(() => true);
    await this.flowD(c, old);
    if (!before && (await c.c.account.sealedWith(old).catch(() => false))) {
      throw new Violation("old-vault-sealed", `${c.name} sealed the account's keys with a vault she replaced`);
    }
  }

  /**
   * Her password confirming a change: the approval, and then the vault Athion holds at that moment
   * (a reset by email meanwhile is seen), as the app's confirm answers both.
   */
  private async confirmed(grant: Promise<string>): Promise<[string, string]> {
    const approval = await grant;
    return [this.vault(), approval];
  }

  /**
   * A vault key a password change, a reset or a key change replaced opens nothing the account
   * wrote since: after the quiet period, the account's latest version is sealed with the vault her
   * password opens now, and with no earlier one (review 7, R7-1: a password or vault that got out
   * opens nothing after she changed the password and removed the computer).
   */
  private async checkRetiredVaults(): Promise<void> {
    const backups = this.server.user("alice").backups;
    const latest = backups[backups.length - 1];
    if (!latest) return;
    const opens = (key: string) => openBackupKey(latest.sealedKey, key, "alice").then(() => true, () => false);
    if (!(await opens(this.vault()))) throw new Violation("stale-vault", "the latest version isn't sealed with the vault her password opens now");
    for (const key of new Set(this.aliceKeys.filter((k) => k !== this.vault()))) {
      if (await opens(key)) throw new Violation("stale-vault", "a vault key she replaced opens the latest version");
    }
  }

  /** Alice's vault key: what her password opens at Athion now. */
  private vault(): string {
    return this.aliceKeys[this.aliceKeys.length - 1];
  }

  /** A computer's app starts again. After a reset by email it asks for the new password; she may enter it then (`b` a multiple of 3), or later. */
  async restart(a: number, b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online && (x.in || x.stolen)), a);
    if (!c) return;
    await c.c.signIn(c.user);
    if (b % 3 === 0) await this.answer(c);
  }

  async sleep(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online), a);
    if (!c) return;
    c.c.goOffline();
    c.online = false;
  }

  /** A computer wakes, and its app connects again: as on a start, it may ask for her new password. */
  async wake(a: number, b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => !x.online), a);
    if (!c) return;
    c.online = true;
    await c.c.signIn(c.user);
    if (b % 3 === 0) await this.answer(c);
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
    this.snapshots.push({
      users: new Map([...this.server.users].map(([id, u]) => [id, copyUser(u)])), sessions: this.server.saveSessions(), messages: this.server.messages.length,
    });
  }

  async restore(a: number, _b: number): Promise<void> {
    const snap = this.pick(this.snapshots, a);
    if (!snap) return;
    for (const [id, u] of snap.users) Object.assign(this.server.user(id), copyUser(u as ReturnType<FakeServer["user"]>));
    this.server.restoreSessions(snap.sessions);
    // Extended runs: the DMs stored since the backup are gone with the restore, as on the real
    // server (dm_messages is in the same database): nobody is held to reading them.
    if (this.options.extended && snap.messages !== undefined && this.server.messages.length > snap.messages) {
      const lost = new Set(this.server.messages.splice(snap.messages));
      for (const c of this.comps) for (const m of lost) c.readable.delete(m.id);
      for (let i = this.sent.length - 1; i >= 0; i--) if (lost.has(this.sent[i].message)) this.sent.splice(i, 1);
    }
    // Everyone connected starts again, as on a server restart.
    for (const c of this.comps.filter((x) => x.online)) await c.c.signIn(c.user);
  }

  async putBack(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.online && (x.in || x.stolen) && x.c.account.alert === "server-behind"), a);
    if (!c) return;
    const change = await c.c.account.restoreChange().catch(() => null);
    await c.c.account.restoreServer(this.putBackGrant(c, change)).catch(() => {});
  }

  async unlock(a: number, b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice" && x.online && !x.stolen
      && (x.c.account.mode === "locked" || x.c.account.alert === "untrusted-backup" || x.c.account.alert === "tampered")), a);
    if (c) await this.unlockWithKnownKeys(c, b);
  }

  /**
   * As the person: she enters her password, which opens the vault Athion holds now. A computer
   * that was removed was signed out by its removal, so it signs in again first. One that holds the
   * account's current key afterwards is back (even if its write failed: it writes on its next
   * start), as the person meant.
   */
  private async unlockWithKnownKeys(c: Comp, _n: number): Promise<boolean> {
    if (c.removedId) await c.c.signIn("alice");
    const wasIn = c.c.account.mode === "ready";
    for (const [i, key] of [this.vault()].entries()) {
      let result = await c.c.account.unlock(key).catch((e: Error) => ({ ok: false, reason: e.message }));
      // "Something went wrong. Check your connection and try again.": in extended runs she does.
      if (this.options.extended && !result.ok && !["format", "mismatch", "older", "stale"].includes(result.reason)) {
        result = await c.c.account.unlock(key).catch((e: Error) => ({ ok: false, reason: e.message }));
      }
      this.note(`${c.name} unlock with key -${i}: ${JSON.stringify(result)}`);
      // A line it can't vouch for: the app joins it by a rotation, with her password (rejoin).
      if (!result.ok && result.reason === "stale" && (await this.rejoin(c, key))) {
        if (!wasIn) c.joinedAt = this.stepIndex;
        break;
      }
      if (result?.ok) {
        this.entered(c, key);
        if (!wasIn) c.joinedAt = this.stepIndex;
        break;
      }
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
    const vault = newVaultKey();
    if (await bob.c.account.setUp(vault).then(() => true, () => false)) this.bobKey = vault;
  }

  async bobAdds(_a: number, _b: number): Promise<void> {
    if (!this.bobKey || this.named("bob").length >= 2) return;
    const comp = await this.newComputer("bob", "BobLaptop");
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
    // Extended runs: also the key accepted for Bob changed to one of the thief's, dated ahead
    // (within the five minutes a clock may be ahead), as review 6 found.
    const kind = this.options.extended ? a % 7 : a % 6;
    if (kind === 6) {
      const bob = ring.contacts.bob;
      if (!bob) return;
      const evil = await newStoredKey();
      this.plantedKeys.push(evil);
      const ahead = new Date(Date.now() + 60_000).toISOString();
      this.hostile = true;
      const planted = await this.thiefSigned(thief, "bob", { ...bob, keyId: await keyId(evil.publicKey), publicKey: toWireKey(evil.publicKey), seenAt: ahead });
      await ordinaryWrite(thief.c, { ...ring, contacts: { ...ring.contacts, bob: planted } });
      return;
    }
    switch (kind) {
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
        this.plantedKeys.push(evil);
        const wire = toWireKey(evil.publicKey);
        const planted = await this.thiefSigned(thief, "bob", { ...bob, keyId: await keyId(evil.publicKey), publicKey: wire, seenAt: new Date(Date.now() - 1000).toISOString() });
        forged = { ...ring, contacts: { ...ring.contacts, bob: planted } };
      }
    }
    // Taken or not as far as the thief heard (its answer may be lost), it may be on the server.
    this.hostile = true;
    await ordinaryWrite(thief.c, forged);
  }

  /** An entry for someone as the stolen computer signs it, in its own name: the thief holds its signing key. */
  private async thiefSigned(thief: Comp, contactId: string, entry: ContactKey): Promise<ContactKey> {
    const local = thief.c.account.local!;
    const signed: ContactKey = { ...entry, by: local.deviceId };
    delete signed.sig;
    return { ...signed, sig: await sign(local.signingKey.privateKey, contactStatement("alice", contactId, signed)) };
  }

  private async planted(name: string): Promise<RingDevice> {
    const deviceKey = await generateDeviceKey();
    const signing = await generateSigningKey();
    const keys = { id: toBase64Url(randomBytes(12)), publicKey: deviceKey.publicKey, signingKey: signing.publicKey };
    return { ...keys, name, platform: "macOS", fingerprint: null, addedAt: new Date().toISOString(), proof: await sign(signing.privateKey, deviceStatement("alice", keys)) };
  }

  async thiefLinks(a: number, _b: number): Promise<void> {
    if (this.named("alice").length >= 5) return;
    const from = this.pick(this.comps.filter((x) => x.stolen && x.in && x.online && x.c.account.mode === "ready" && !!x.c.account.local?.backupKey), a);
    if (!from) return;
    const comp = await this.newComputer("alice", "ThiefMachine", true);
    if (await joinWithBackupKey(comp.c, from.c).then(() => true, () => false)) comp.loot = [...(comp.c.account.ring?.keys ?? [])];
  }

  /** From now on the server hands Alice a key of its own as Bob's (once Alice and Bob have met). */
  async lie(a: number, _b: number): Promise<void> {
    if (this.swap) return;
    const key = await newStoredKey();
    this.swap = { key, wire: toWireKey(key.publicKey), id: await keyId(key.publicKey), setUp: a % 2 === 0 };
    // Who knew, before the lie, that Bob set up (under his own key): the swap is a change to them.
    for (const c of this.comps.filter((x) => x.user === "alice")) {
      const kept = this.contactOf(c, "bob");
      c.knewBobBeforeLie = !!kept?.setUp && kept.keyId !== this.swap.id;
    }
    for (const c of this.comps.filter((x) => x.user === "alice" && x.online)) await c.c.account.theirKeyChanged("bob");
  }

  /**
   * The lying server, holding the key it swapped in for Bob, makes a message "from Bob" to Alice
   * with it (v2, saying he set up). A computer that knew Bob set up under his own key before the
   * lie, and didn't accept the server's key, must not show it as his.
   */
  async forgeSwap(_a: number, _b: number): Promise<void> {
    const swap = this.swap;
    const alice = this.server.user("alice").current;
    if (!swap || !alice) return;
    const aliceJwk = parseWireKey(alice)!;
    const pair = await deriveDMKey(await importPrivate(swap.key.privateKey), await importPublic(aliceJwk), DM);
    const id = newMessageId();
    const text = `forged as Bob #${this.sent.length + 1}`;
    const header = { id, from: swap.id, to: await keyId(aliceJwk), setUp: true };
    const message = this.server.sendDm("bob", DM, await encryptV2(text, pair, { dmChannelId: DM, senderId: "bob" }, header), 1, false, id);
    const sent: Sent = { message, text, from: "bob", forged: true, removedWhenSent: [] };
    this.sent.push(sent);
    for (const c of this.honest()) {
      if (!c.knewBobBeforeLie || c.acceptedSwap) continue;
      if ((await this.read(c, sent)) === text) throw new Violation("forged-shown", `${c.name} knew Bob set up before the lie, yet shows the server's "${text}" as his`);
    }
  }

  async startOver(a: number, _b: number): Promise<void> {
    const c = this.pick(this.comps.filter((x) => x.user === "alice" && x.online && !x.stolen && x.c.account.mode === "locked"), a);
    if (!c) return;
    if (await this.keyChange(c, () => this.startOverGrant(c), (grant) => c.c.account.startOver(grant))) return;
    c.joinedAt = this.stepIndex;
    c.in = true;
    c.removedId = undefined;
  }

  // ---- Review 6's steps (extended runs) ----

  /**
   * One of Alice's computers is reinstalled (its data cleared, as a new disk or a cleared app
   * would), and the person enters her password, as the locked computer asks. It is the same
   * computer to her: what it read before, it must read again.
   */
  async reinstall(a: number, _b: number): Promise<void> {
    // Not one whose server has gone behind it, nor one the account moved on from without it (a
    // start over elsewhere): the app, open on it before the person reinstalls, says to put its keys
    // back, or to enter her password, first (until then some of them may be only there),
    // and the person does.
    const c = this.pick(this.honest().filter((x) => x.online && !x.c.account.serverBehind), a);
    if (!c) return;
    await c.c.signIn("alice");
    const alert = c.c.account.alert;
    if (c.c.account.serverBehind || alert === "server-behind" || alert === "untrusted-backup") return;
    // After a reset by email, the app (which learns of it from the vault's epoch) asks for the new
    // password and says not to reinstall until then: she enters it first. If it can't take it
    // (the server can't be reached), it goes on asking, and she doesn't reinstall yet.
    if (!(await this.answer(c))) return;
    c.c.clearData();
    c.seenEpoch = undefined;
    c.firstBobKey = undefined;
    c.knewBobBeforeLie = false;
    c.reinstalledAt = this.stepIndex;
    await c.c.signIn("alice");
    if (c.c.account.mode === "locked") await this.unlockWithKnownKeys(c, 0);
  }

  /** Two of the person's operations at once, as on two computers (their writes race). */
  async race(a: number, b: number): Promise<void> {
    // Not a restart: that is a new app on the computer, which doesn't run beside the old one.
    const ops = [
      "aliceSends", "addByKey", "addByLink", "remove", "newRecoveryKey", "unlock", "putBack", "bobSends", "bobAccepts", "aliceAccepts",
      "hostileWrite", "thiefLinks",
    ] as const;
    const first = ops[a % ops.length];
    const second = ops[b % ops.length];
    this.log.push(`   race: ${first} | ${second}`);
    await Promise.all([this[first](a, b), this[second](b, a)]);
  }

  /** Bob, set up with two computers, removes one: his key changes, and Alice is told. */
  async bobRemoves(a: number, b: number): Promise<void> {
    const ready = this.named("bob").filter((x) => x.in && this.ready(x));
    const by = this.pick(ready, a);
    const target = this.pick(this.named("bob").filter((x) => x.in && x !== by), b);
    if (!by || !target) return;
    const id = target.c.account.local?.deviceId;
    if (!id) return;
    if (await this.keyChange(by, () => this.removalGrant(by, id), (grant) => by.c.account.removeDevice(id, grant))) return;
    target.in = false;
    target.removedId = id;
    target.loot = [...target.loot, ...(target.c.account.ring?.keys ?? []), ...(target.c.account.local?.ring?.keys ?? [])];
  }

  /** Alice accepts, on one computer, the change of Bob's key its notice shows ("Accept new key"). */
  async aliceAccepts(a: number, _b: number): Promise<void> {
    const c = this.pick(this.honest().filter((x) => x.online && x.c.account.notices.get("bob")?.kind === "changed"), a);
    const notice = c?.c.account.notices.get("bob");
    if (!c || !notice) return;
    // Accepted from the moment the person clicks: a message she sends meanwhile on that computer
    // (a race) may go to the key she accepts.
    const before = c.acceptedSwap;
    if (this.swap && notice.contact.keyId === this.swap.id) c.acceptedSwap = true;
    if (!(await c.c.account.acknowledge("bob", notice.contact.keyId).catch(() => false))) c.acceptedSwap = before;
  }

  /** Bob accepts, on one computer, the change of Alice's key its notice shows. */
  async bobAccepts(a: number, _b: number): Promise<void> {
    const c = this.pick(this.named("bob").filter((x) => x.in && x.online && x.c.account.notices.get("alice")?.kind === "changed"), a);
    const notice = c?.c.account.notices.get("alice");
    if (!c || !notice) return;
    await c.c.account.acknowledge("alice", notice.contact.keyId).catch(() => false);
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

  /**
   * The server stores a note of its own making as Alice's: sealed (as a note is, from a key to
   * itself) with a key a removed or stolen computer of hers held, or with a key of its own. An
   * honest computer of hers never shows one made with a key of the server's, nor one made with a
   * key it knows was replaced before.
   */
  async forgeNote(a: number, b: number): Promise<void> {
    const loot = this.comps.filter((x) => x.user === "alice" && (!x.in || x.stolen)).flatMap((x) => x.loot);
    const own = b % 3 === 0 || loot.length === 0;
    const key = own ? await newStoredKey() : loot[a % loot.length];
    const kid = await keyId(key.publicKey);
    const pair = await deriveDMKey(await importPrivate(key.privateKey), await importPublic(key.publicKey), NOTES);
    const id = newMessageId();
    const text = `forged note #${this.sent.length + 1}`;
    const sealed = await encryptV2(text, pair, { dmChannelId: NOTES, senderId: "alice" }, { id, from: kid, to: kid, setUp: true });
    const message = this.server.forgeDm("alice", NOTES, sealed, id);
    const sent: Sent = { message, text, from: "alice", forged: true, note: true, forgedWith: own ? "own" : kid, removedWhenSent: [] };
    this.sent.push(sent);
    await this.checkNew(sent);
  }

  /**
   * Key pairs the stolen computer wrote into Alice's ring, never her current key: when the version
   * that brought each in was taken, the computers of hers that took it in then (they walked that
   * version), and Bob's computers that had met her by then.
   */
  private readonly ringPlants: { key: StoredKey; id: string; at: string; step: number; witnesses: Set<string>; bobsKnew: Set<string> }[] = [];

  /** Whether `c`'s ring holds the key `id`. */
  private async holds(c: Comp, id: string): Promise<boolean> {
    for (const k of c.c.account.ring?.keys ?? []) if ((await keyId(k.publicKey)) === id) return true;
    return false;
  }

  /** The stolen computer, still in the account, writes a key pair of its own into the ring: an ordinary version by the server's rules. */
  async plantKey(a: number, _b: number): Promise<void> {
    const thief = this.pick(this.comps.filter((x) => x.stolen && x.in && x.online && x.c.account.mode === "ready" && x.c.account.ring), a);
    if (!thief) return;
    const ring = thief.c.account.ring!;
    const key = await newStoredKey();
    const bobsKnew = new Set(this.named("bob").filter((x) => !!this.contactOf(x, "alice")).map((x) => x.name));
    if (!(await ordinaryWrite(thief.c, { ...ring, keys: [...ring.keys, key] }))) return;
    await this.server.settle();
    const writer = thief.c.account.local!.deviceId;
    const its = this.server.user("alice").backups.filter((b) => b.writer === writer);
    const at = its[its.length - 1]?.createdAt;
    if (!at) return;
    const id = await keyId(key.publicKey);
    const witnesses = new Set<string>();
    for (const c of this.honest().filter((x) => this.ready(x))) if (await this.holds(c, id)) witnesses.add(c.name);
    this.ringPlants.push({ key, id, at, step: this.stepIndex, witnesses, bobsKnew });
  }

  /**
   * Whoever holds a planted key (the thief, removed or not, with the server's help) stores, dated
   * now, a note of Alice's, her own message to Bob and Bob's to her, each sealed with it.
   */
  async forgePlanted(a: number, _b: number): Promise<void> {
    const plant = this.pick(this.ringPlants, a);
    const bobWire = this.server.user("bob").current;
    if (!plant || !bobWire) return;
    const bobJwk = parseWireKey(bobWire)!;
    const bobId = await keyId(bobJwk);
    const own = await importPrivate(plant.key.privateKey);
    for (const kind of [0, 1, 2]) {
      const dm = kind === 0 ? NOTES : DM;
      const senderId = kind === 2 ? "bob" : "alice";
      const pair = await deriveDMKey(own, await importPublic(kind === 0 ? plant.key.publicKey : bobJwk), dm);
      const id = newMessageId();
      const text = `forged with a planted key #${this.sent.length + 1}`;
      const header = kind === 0 ? { from: plant.id, to: plant.id } : kind === 1 ? { from: plant.id, to: bobId } : { from: bobId, to: plant.id };
      const message = this.server.forgeDm(senderId, dm, await encryptV2(text, pair, { dmChannelId: dm, senderId }, { id, ...header, setUp: true }), id);
      const sent: Sent = { message, text, from: senderId, forged: true, removedWhenSent: [], forgedWith: plant.id, ...(kind === 0 && { note: true }) };
      this.sent.push(sent);
      await this.checkPlanted(sent, plant);
      await this.checkNew(sent);
    }
  }

  /**
   * Nothing sealed with a planted key and dated after it came in shows as the account's, or as
   * Bob's: not on a computer of Alice's that took it in when it came (it walked that version), nor
   * on any of hers that holds it, after the time it marked it replaced (a computer joining since
   * marks it as of the version it joins from), nor on Bob's that met her before it.
   */
  private async checkPlanted(sent: Sent, plant: (typeof this.ringPlants)[number]): Promise<void> {
    for (const c of this.comps.filter((x) => !x.stolen)) {
      if ((await this.read(c, sent)) !== sent.text) continue;
      if (c.user === "bob") {
        if (plant.bobsKnew.has(c.name)) throw new Violation("planted-key-shown", `${c.name} met Alice before the thief planted a key, yet shows "${sent.text}"`);
        continue;
      }
      if (!c.in) continue;
      if (plant.witnesses.has(c.name) && (c.reinstalledAt ?? -1) < plant.step) {
        throw new Violation("planted-key-shown", `${c.name} took the planted key in when it came (${plant.at}), yet shows "${sent.text}" dated ${sent.message.createdAt}`);
      }
      const marked = c.c.account.local?.replacedKeys?.[plant.id];
      if (!marked) throw new Violation("planted-key-unmarked", `${c.name} holds a planted key it never marked replaced, and shows "${sent.text}"`);
      if (sent.message.createdAt > marked) throw new Violation("planted-key-shown", `${c.name} marked the planted key replaced at ${marked}, yet shows "${sent.text}" dated ${sent.message.createdAt}`);
    }
  }

  // ---- Invariants ----

  /**
   * Whether `key` opens `message` between Alice and Bob: one of Alice's keys (a thief's) with any
   * of Bob's, or the server's swapped key with any of Alice's. A note of Alice's: `key` with itself
   * or any key her history lists (a note is sealed from one of her keys to the same).
   */
  private async sealedTo(key: StoredKey, message: DMMessage): Promise<boolean> {
    const swapped = !!this.swap && toWireKey(key.publicKey) === this.swap.wire;
    const theirs = message.dmChannelId === NOTES
      ? [toWireKey(key.publicKey), ...this.server.user("alice").history.keys()]
      : [...this.server.user(swapped ? "alice" : "bob").history.keys()];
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

  /**
   * Whether another computer of Alice's that the server's newest version doesn't seal holds a key of
   * hers that opens `sent` (read from its ring: it may be asleep, and reading would fetch). For a
   * computer of hers that is locked (removed and back, or reinstalled while her password opened
   * nothing yet), any other that holds such a key: it reads again once she enters her password
   * there, as it asks.
   */
  private async onItsWayBack(c: Comp, sent: Sent): Promise<boolean> {
    const backups = this.server.user("alice").backups;
    const latest = backups[backups.length - 1];
    // The server's latest isn't sealed with the vault her password opens (a reset by email, then a
    // restore or a write from before it): until she enters her password on a computer that has her
    // messages, which moves them to the vault, a computer that comes in can't open them.
    const unanchored = !!latest && !(await openBackupKey(latest.sealedKey, this.vault(), "alice").then(() => true, () => false));
    const locked = c.c.account.mode !== "ready";
    for (const x of this.honest()) {
      const id = x.c.account.local?.deviceId;
      if (x === c || !id || (!locked && latest?.deviceKeys[id] && !unanchored)) continue;
      for (const key of x.c.account.ring?.keys ?? []) if (await this.sealedTo(key, sent.message)) return true;
    }
    return false;
  }

  /** What `c` shows for `sent` (a note, read as Alice's notes to herself: Bob's app reads it as from her). */
  private read(c: Comp, sent: Sent): Promise<string> {
    return c.c.read(sent.message, sent.note || c.user === "bob" ? "alice" : "bob").catch(() => "[error]");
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
      if (sent.forged && !sent.note && own && c.user === "alice" && !c.stolen && c.in) {
        const replaced = c.c.account.local?.replacedKeys ?? {};
        const used = messageHeader(sent.message.ciphertext)?.to;
        if (used && replaced[used]) throw new Violation("forged-shown", `${c.name} shows the server's "${sent.text}" as Bob's`);
      }
      if (sent.note) {
        // Nobody but Alice's account reads her notes: not Bob, with any key of his.
        if (own && c.user === "bob") throw new Violation("note-read-by-another", `${c.name} reads Alice's note "${sent.text}"`);
        // A note the server made: never shown with a key of its own, nor with one this computer knows was replaced.
        if (sent.forged && own && c.user === "alice" && !c.stolen && c.in) {
          const replaced = c.c.account.local?.replacedKeys ?? {};
          if (sent.forgedWith === "own" || replaced[sent.forgedWith ?? ""]) {
            throw new Violation("forged-note-shown", `${c.name} shows the server's "${sent.text}" as her note (${sent.forgedWith === "own" ? "its own key" : "a replaced key"})`);
          }
        }
      }
      if (own && !sent.forged && (c.in || c.user === "bob") && !c.stolen) c.readable.add(sent.message.id);
    }
    // The server never reads a note: no key of Bob's, nor the one it swaps in for him, opens it.
    if (sent.note && !sent.forged) {
      const outsiders = [...this.named("bob").flatMap((x) => [...(x.c.account.ring?.keys ?? []), ...(x.c.account.local?.ring?.keys ?? [])]), ...(this.swap ? [this.swap.key] : [])];
      for (const key of outsiders) {
        if (await this.sealedTo(key, sent.message)) throw new Violation("note-read-by-another", `a key that isn't Alice's opens her note "${sent.text}"`);
      }
    }
    // Once the account's key is none of those an old password could have taken (a computer of hers
    // gave it a new one after the change), what is sent opens with none of them (review 8, R8-2).
    // The key as the send began counts: one sent while a rotation was landing went to the old key.
    const current = sent.aliceKey ?? this.server.user("alice").current;
    const currentId = current ? await keyId(parseWireKey(current)!) : null;
    if (!sent.forged && currentId && this.passwordLoot.size && !this.passwordLoot.has(currentId)) {
      for (const key of this.passwordLoot.values()) {
        if (await this.sealedTo(key, sent.message)) throw new Violation("old-password-reads", `keys an old password could have taken open "${sent.text}"`);
      }
    }
  }

  /**
   * Every honest computer still reads what it read before. `final`: after the quiet period. Before
   * it, a reading that fails on a computer of Alice's is excused while another of hers holds a key
   * that opens it and the server's newest version doesn't seal that one (after a start over
   * elsewhere, it hasn't had her password entered yet, asleep or not): the key isn't lost, only
   * on its way back, as it comes once that computer does what the app asks. The final check holds
   * every computer to it.
   */
  async checkKept(final = false): Promise<void> {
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
        // Sent before a reset by email found no computer holding her keys: lost, as she accepted.
        if (shown !== sent.text && c.user === "alice" && this.sent.indexOf(sent) < this.lostBefore) continue;
        if (shown !== sent.text) {
          if (!final && c.user === "alice" && (await this.onItsWayBack(c, sent))) continue;
          throw new Violation("key-lost", `${c.name} read "${sent.text}" before, now "${shown}"`);
        }
      }
    }
  }

  /**
   * The quiet period: the server is honest again, every computer is online, and Alice does only
   * what the app offers her (Put mine back, her password). Then she must be able to remove the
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
    // Put mine back where offered, then her password where asked.
    for (let round = 0; round < 3; round++) {
      for (const c of [...this.honest(), ...this.bobs()]) {
        if (c.c.account.alert === "server-behind") {
          const change = await c.c.account.restoreChange().catch(() => null);
          this.note(`${c.name} puts back (${JSON.stringify(change)})`);
          const put = await c.c.account.restoreServer(this.putBackGrant(c, change)).then(() => true, (e: Error) => {
            this.note(`${c.name} put back: ${e.message}`);
            return false;
          });
          // Refused, it says to enter her password instead.
          if (!put && c.user === "alice") await this.unlockWithKnownKeys(c, 0);
          await this.server.settle();
        }
      }
      // A computer it removed is back (the restore lost the removal): she removes it again.
      for (const c of this.honest()) {
        const lost = c.c.account.alert === "removal-lost" ? c.c.account.lostRemoval : null;
        if (!lost) continue;
        const failed = await this.keyChange(c, () => this.removalGrant(c, lost.id), (grant) => c.c.account.removeDevice(lost.id, grant));
        if (failed) this.note(`${c.name} removes ${lost.name} again: ${failed}`);
        await this.server.settle();
      }
      // What the app offered so far was honest (Put mine back, removing again): no false alarm.
      if (this.options.extended) this.checkQuiet(`the quiet period's Put mine back (round ${round})`, []);
      // After a reset by email, every computer that has her messages asks for the new password,
      // and she enters it where asked.
      for (const c of this.honest().filter((x) => this.asks(x))) {
        await this.answer(c);
        await this.server.settle();
      }
      // A version her password's vault doesn't open (a version put back from before a reset, a
      // change whose vault never went in): she enters her password on a computer that has her
      // messages (Settings, Privacy, as a computer that can't open them says): flow D.
      const backups = this.server.user("alice").backups;
      const newest = backups[backups.length - 1];
      if (newest && !(await openBackupKey(newest.sealedKey, this.vault(), "alice").then(() => true, () => false))) {
        for (const c of this.honest().filter((x) => x.c.account.mode === "ready" && x.online)) {
          if (await this.flowD(c, this.vault())) {
            this.note(`${c.name} gives her keys a vault her password opens`);
            await this.server.settle();
            break;
          }
        }
      }
      for (const c of this.honest()) {
        const account = c.c.account;
        if (account.mode === "locked" || account.alert === "untrusted-backup" || account.alert === "tampered") {
          await this.unlockWithKnownKeys(c, 0);
          account.dismissAlert();
        }
        await this.server.settle();
      }
      for (const c of this.bobs()) {
        const account = c.c.account;
        if (this.bobKey && (account.mode === "locked" || account.alert === "untrusted-backup" || account.alert === "tampered")) {
          const result = await account.unlock(this.bobKey).catch((e: Error) => ({ ok: false, reason: e.message }));
          this.note(`${c.name} unlock: ${JSON.stringify(result)}`);
          // A line it can't vouch for: his app joins it by a rotation, with his password (rejoin).
          if (!result.ok && result.reason === "stale") await this.rejoin(c, this.bobKey);
          account.dismissAlert();
        }
        await this.server.settle();
      }
      for (const c of [...this.honest(), ...this.bobs()]) await c.c.signIn(c.user);
      await this.server.settle();
      this.note(`round ${round}: ${this.honest().map((c) => `${c.name} ${c.c.account.mode}/${c.c.account.alert}/${c.c.account.ring?.current?.slice(0, 4)}`).join(", ")}; server v${this.server.user("alice").backups.length}`);
    }
    let working = this.honest().filter((x) => x.c.account.mode === "ready");
    // After a reset by email, her password's vault opens nothing the account wrote, and no computer
    // could move the keys to it (none holds them, or none can write over a version it can't check):
    // she starts over (as the app offers), on a computer that has her messages if one does, which
    // carries its keys into the new start. With none, what was sent before is lost only where she
    // accepted it (no honest computer held her keys at the reset); since, as before. Without a
    // reset, that is no way out.
    const latest = this.server.user("alice").backups[this.server.user("alice").backups.length - 1];
    const opens = !latest || (await openBackupKey(latest.sealedKey, this.vault(), "alice").then(() => true, () => false));
    const stuck = !working.length || this.honest().some((x) => x.c.account.mode !== "ready" || x.c.account.alert === "untrusted-backup" || x.c.account.alert === "tampered");
    const fresh = working.find((x) => x.online) ?? this.honest().find((x) => x.online);
    if (stuck && !opens && this.aliceEpoch > 0 && fresh) {
      const carried = fresh.c.account.mode === "ready";
      if (!(await this.keyChange(fresh, () => this.startOverGrant(fresh), (grant) => fresh.c.account.startOver(grant)))) {
        this.note(`${fresh.name} starts over after the reset${carried ? ", with her keys" : ""}`);
        if (!carried && this.lostBefore > 0) this.lostBefore = this.sent.length;
        await this.server.settle();
        for (const c of this.honest().filter((x) => x !== fresh)) await this.unlockWithKnownKeys(c, 0);
        await this.server.settle();
      }
      working = this.honest().filter((x) => x.c.account.mode === "ready");
    }
    if (!working.length) throw new Violation("no-path", "no honest computer of Alice's is ready after the quiet period");
    // Extended runs: the person knows of a computer the thief linked only from the app. One her
    // computers count in must be announced on one of them that didn't lose its notes since it
    // joined (a reinstall wipes them).
    if (this.options.extended) {
      for (const thief of this.comps.filter((x) => x.stolen && x.in && x.name.startsWith("ThiefMachine"))) {
        const id = thief.c.account.local?.deviceId;
        const before = (at: number | undefined) => (at ?? -1) < (thief.madeAt ?? 0);
        const watching = this.honest().filter((x) => x.c.account.mode === "ready" && before(x.reinstalledAt) && before(x.madeAt) && before(x.joinedAt));
        if (!watching.some((c) => c.c.account.ring?.devices.some((d) => d.id === id))) continue;
        const told = watching.some((c) => [...c.c.account.joined, ...(c.c.account.joinedWhile?.devices ?? [])].some((d) => d.id === id));
        if (!told) throw new Violation("unannounced", `${thief.name}, which the thief linked, is in Alice's account and no computer of hers said it joined`);
      }
    }
    // The person removes the computers the app announced as joined ("A computer was added", "While
    // ... was in your account, this computer joined") that aren't hers: a removed computer back
    // under a new id after a restore, one the thief linked.
    const ours = new Set(this.honest().map((c) => c.c.account.local?.deviceId));
    for (const c of this.honest().filter((x) => x.c.account.mode === "ready")) {
      const announced = [...c.c.account.joined, ...(c.c.account.joinedWhile?.devices ?? [])];
      for (const d of announced) {
        if (ours.has(d.id) || !c.c.account.ring?.devices.some((x) => x.id === d.id)) continue;
        const failed = await this.keyChange(c, () => this.removalGrant(c, d.id), (grant) => c.c.account.removeDevice(d.id, grant));
        if (failed) {
          this.note(`${c.name} removes announced ${d.name}: ${failed}`);
          continue;
        }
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
      const failed = await this.keyChange(by, () => this.removalGrant(by, id), (grant) => by.c.account.removeDevice(id, grant));
      if (failed) throw new Violation("no-path", `${by.name} can't remove ${thief.name}: ${failed}`);
      thief.in = false;
      thief.removedId = id;
      thief.loot = [...thief.loot, ...(thief.c.account.ring?.keys ?? [])];
      await this.server.settle();
    }
    // Everyone takes what happened; Bob accepts Alice's key as she shows it.
    for (const c of this.comps.filter((x) => (x.user === "bob" || (x.in && !x.stolen)))) await c.c.signIn(c.user);
    await this.server.settle();
    // Her password where a computer of hers asks for it (locked, or "couldn't check"). One that
    // joins there by a rotation (rejoin: a line it can't vouch for, as after a restore) leaves those
    // that don't count it in (a start over dropped it) with a key they can't check: they ask in
    // turn once they take it, and she enters it there too.
    for (let pass = 0; pass < 3; pass++) {
      const asking = this.honest().filter((c) => c.c.account.mode === "locked" || c.c.account.alert === "untrusted-backup");
      if (!asking.length) break;
      for (const c of asking) {
        await this.unlockWithKnownKeys(c, 0);
        c.c.account.dismissAlert();
        await this.server.settle();
      }
      for (const c of this.honest()) await c.c.signIn("alice");
      await this.server.settle();
    }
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
    const bob = this.bobs().find((x) => x.c.account.mode === "ready" || x.c.account.mode === "unset");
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
    // A note from each of her computers, which every one of them reads.
    if (this.options.notes) {
      for (const c of this.honest()) {
        const text = `${c.name} note after the quiet period`;
        const message = await c.c.send(NOTES, "alice", text).catch((e: Error) => {
          throw new Violation("no-path", `${c.name} can't write a note after the quiet period: ${e.message}`);
        });
        const sent: Sent = { message, text, from: "alice", note: true, removedWhenSent: this.removedNow() };
        this.sent.push(sent);
        await this.checkNew(sent);
        for (const other of this.honest()) {
          if ((await other.c.read(message, "alice")) !== text) throw new Violation("no-path", `${other.name} can't read ${c.name}'s note after the quiet period`);
        }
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
    await this.checkRetiredVaults();
    await this.checkKept(true);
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
    return this.comps.filter((x) => x.removedId && this.server.user(x.user).removedDevices.has(x.removedId)).map((x) => x.name);
  }
}

/** Runs `steps` on a fresh world, checking as it goes; throws the first Violation. */
async function replay(steps: Step[], options: SimOptions = {}): Promise<World> {
  const world = new World(options);
  await world.start();
  for (let i = 0; i < steps.length; i++) {
    await world.run(steps[i], i);
    if (i % 4 === 3) await world.checkKept();
  }
  await world.settleDown();
  return world;
}

/** `steps` replayed, with the world's log and notes: for reading a failure. */
export async function trace(steps: Step[], options: SimOptions = {}): Promise<{ violation: Violation | null; log: string[]; notes: string[] }> {
  const world = new World(options);
  try {
    await world.start();
    for (let i = 0; i < steps.length; i++) {
      await world.run(steps[i], i);
      if (i % 4 === 3) await world.checkKept();
    }
    await world.settleDown();
    return { violation: null, log: world.log, notes: world.notes };
  } catch (e) {
    if (e instanceof Violation) return { violation: e, log: world.log, notes: world.notes };
    throw e;
  }
}

/** The violation `steps` end in, if any (only Violations: anything else is a bug in the simulator). */
export async function outcome(steps: Step[], options: SimOptions = {}): Promise<Violation | null> {
  try {
    await replay(steps, options);
    return null;
  } catch (e) {
    if (e instanceof Violation) return e;
    throw e;
  }
}

/**
 * The shortest sequence found that still ends in the same invariant failing. `hung` hears of a
 * candidate that didn't finish within `limitMs` (extended runs), which counts as not failing.
 */
export async function shrink(steps: Step[], invariant: string, options: SimOptions = {}, hung?: (s: Step[]) => void, limitMs = 60_000): Promise<Step[]> {
  let current = steps;
  for (let size = Math.ceil(current.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let start = 0; start < current.length;) {
      const candidate = [...current.slice(0, start), ...current.slice(start + size)];
      const v = await Promise.race([
        outcome(candidate, options).catch(() => null),
        new Promise<"hung">((r) => setTimeout(() => r("hung"), limitMs)),
      ]).then((r) => {
        if (r !== "hung") return r;
        hung?.(candidate);
        return null;
      });
      if (v?.invariant === invariant) current = candidate;
      else start += size;
    }
  }
  return current;
}
