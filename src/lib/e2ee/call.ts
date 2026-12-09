// The client side of an end-to-end encrypted call (docs/E2EE.md, "How a change happens"):
// one MLS member for one voice channel, driven by the gateway's e2ee_* events, handing frame
// keys to LiveKit through a KeySink.
//
// - Events are processed strictly in order, one at a time.
// - After every epoch change the other members' keys go in at once, then e2ee_ready is sent.
//   This client's own new key waits for e2ee_execute, because LiveKit starts sending with an
//   own key the moment it is set, and the others may not have it yet. Creating the group
//   (epoch 0, alone) sets the own key straight away.
// - A commit or welcome this client can't process sends e2ee_reset with a fresh key package;
//   the server takes it out and adds it back.
// - Whenever this client is out of the group (resetting, failed, disposed to rejoin) its own key
//   is dropped: nothing it sends can be heard under a key the group has moved on from, which
//   whoever just left still holds.
// - The key schedule (docs/E2EE.md, "The key schedule"): X is the last epoch this client
//   executed, the one it sends with. An execute deadline is armed when the first epoch after X is
//   entered, 5 s on, and only ever moves earlier: to 1.5 s after an epoch whose roster lacks
//   someone who held X's keys. At the deadline this client executes the newest epoch it holds, as
//   on e2ee_execute. Only X's and the newest epoch's slots stay live, and X's goes 2 s after the
//   next execute (sooner after a shrink).
// - The sink hears the group and its live epochs whenever they change, the group before an
//   epoch's keys go in, and null while there is none: only members are heard and shown, only
//   live slots decrypt, and every other key is destroyed (docs/E2EE.md, "Who is heard").
import type { E2EEClientEvent, E2EEServerEvent } from "@/types/shared.js";
import { dbg } from "@/lib/debug.js";
import { CallMember, identityFingerprint, type E2eeMember, type E2eePurpose } from "./pkg/flux_e2ee.js";
import { loadE2ee } from "./wasm";
import { fromBase64, toBase64 } from "./base64.js";
import type { FrameGroup } from "./verified-frames.js";

export type FramePurpose = E2eePurpose;

const PURPOSES: readonly FramePurpose[] = ["voice", "screen"];

/** LiveKit's default key ring size. A frame key's index is its epoch mod this. */
const KEY_RING_SIZE = 16;

export function keyIndex(epoch: number): number {
  return epoch % KEY_RING_SIZE;
}

/** Where frame keys go: LiveKit's key provider in the webview, or the native voice engine. */
export interface KeySink {
  /**
   * The key for frames from participant `identity` (their user id) in the `purpose` room. A
   * returned promise is awaited before e2ee_ready, so "ready" means the keys are in place.
   */
  setRemoteKey(purpose: FramePurpose, identity: string, index: number, key: Uint8Array): void | Promise<void>;
  /**
   * The key this client sends with. Sending switches to it as soon as it is set. A returned
   * promise that rejects means it didn't: the client resets.
   */
  setOwnKey(purpose: FramePurpose, index: number, key: Uint8Array): void | Promise<void>;
  /**
   * The group as of its latest epoch (every member's user id, this client's included) and the
   * epochs whose keys are live, told before an epoch's keys go in and whenever the live epochs
   * change; null while there is none (joining, resetting, failed). Only members' frames may be
   * played or shown, only under a live epoch's key, and every other key is destroyed: all of a
   * non-member's, and a member's at any epoch that isn't live.
   */
  setGroup?(group: FrameGroup | null): void | Promise<void>;
  /** This client stops sending under its own key until the next setOwnKey. */
  dropOwnKey?(): void | Promise<void>;
}

export type E2EEState = "securing" | "encrypted" | "failed";

interface E2EERosterEntry {
  userId: string;
  /** Device key fingerprint, 32 lowercase hex characters. */
  fingerprint: string;
}

export interface E2EEStatus {
  /** "securing" until this client can hear and be heard; "failed" if the group can't be joined. */
  state: E2EEState;
  epoch: number | null;
  /** 30 digits in six groups of five; the same for everyone in the same group and epoch. */
  callCode: string | null;
  /** Who holds the keys (the MLS group), this client included. */
  roster: E2EERosterEntry[];
}

export interface CallE2EEOptions {
  channelId: string;
  selfUserId: string;
  /** The device identity's bytes (src/lib/e2ee/identity.ts). */
  identity: Uint8Array;
  /** Sends a gateway event. */
  send(event: E2EEClientEvent): void;
  keys: KeySink;
  /** The key schedule's times (KEY_SCHEDULE); for tests. */
  schedule?: Partial<KeySchedule>;
  /** The clock, in ms; for tests. */
  now?: () => number;
}

/** Resets in a row without reaching a working epoch before giving up ("failed"). */
const MAX_RESETS_IN_A_ROW = 3;

/** The times of the key schedule (docs/E2EE.md, "The key schedule"). The iPhone uses the same. */
export interface KeySchedule {
  /**
   * From entering the first epoch after the executed one to executing the newest held epoch
   * without e2ee_execute. The server executes once everyone is ready or 1.5 s after the commit.
   */
  executeDeadlineMs: number;
  /** From entering an epoch that lacks someone who held the executed epoch's keys, at most. */
  shrinkDeadlineMs: number;
  /** From an execute to overwriting the epoch executed before it (frames in flight). */
  retireAfterMs: number;
}

const KEY_SCHEDULE: KeySchedule = { executeDeadlineMs: 5000, shrinkDeadlineMs: 1500, retireAfterMs: 2000 };

type Roster = E2EERosterEntry[];

/**
 * Whether someone who held the keys of `executed` (other than this client's own leaf) is missing
 * from `roster`, as a user and device pair: a member who left, or a device replaced by another
 * under the same user id. Either still holds the executed epoch's keys.
 */
export function rosterShrank(executed: Roster, roster: Roster, self: string, selfFingerprint: string | null): boolean {
  return executed.some((m) => {
    if (m.userId === self && (selfFingerprint === null || m.fingerprint === selfFingerprint)) return false;
    return !roster.some((r) => r.userId === m.userId && r.fingerprint === m.fingerprint);
  });
}

const SECURING: E2EEStatus = { state: "securing", epoch: null, callCode: null, roster: [] };

/**
 * One call's encryption. Create it right after joining the voice channel (it sends
 * e2ee_key_package itself), pass it every e2ee_* event for the channel with handle(), and
 * dispose() it on leaving.
 */
export class CallE2EE {
  private member: CallMember | null = null;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();
  private current: E2EEStatus = SECURING;
  private readonly listeners = new Set<(status: E2EEStatus) => void>();
  private readonly schedule: KeySchedule;
  private readonly now: () => number;
  /** This client's device key fingerprint, once the core is loaded. */
  private selfFingerprint: string | null = null;
  /** X: the last epoch this client executed (its own key is the one it sends with), and R_X. */
  private executed: { epoch: number; roster: Roster } | null = null;
  /** The newest epoch entered, and who is in it. */
  private newest: { epoch: number; roster: Roster } | null = null;
  /** This client's keys for the newest epoch, while its e2ee_execute hasn't come ("held"). */
  private heldOwnKeys: { epoch: number; keys: Map<FramePurpose, Uint8Array> } | null = null;
  /** When the held epoch is executed without e2ee_execute (epoch ms); only ever moves earlier. */
  private deadlineAt: number | null = null;
  /** When the first epoch since X that lacks someone of R_X was entered. */
  private shrinkAt: number | null = null;
  /** The epoch executed before X, live until `until` while no newer epoch is entered. */
  private retiring: { epoch: number; until: number } | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private retireTimer: ReturnType<typeof setTimeout> | null = null;
  private resetsInARow = 0;

  constructor(private readonly opts: CallE2EEOptions) {
    this.schedule = { ...KEY_SCHEDULE, ...opts.schedule };
    this.now = opts.now ?? Date.now;
    // Until this client is in a group, it is heard under no key and hears nobody (a client
    // restarted to rejoin may still hold the last call's).
    this.leaveKeys();
    this.enqueue(async () => {
      try {
        await loadE2ee();
        if (this.disposed) return;
        this.selfFingerprint = identityFingerprint(opts.identity);
        this.member = new CallMember(opts.identity, opts.selfUserId);
        this.send({ type: "e2ee_key_package", channelId: opts.channelId, keyPackage: toBase64(this.member.keyPackage()) });
      } catch (err) {
        this.log("could not start", err);
        this.setStatus({ ...SECURING, state: "failed" });
      }
    });
  }

  get status(): E2EEStatus {
    return this.current;
  }

  /** Calls `listener` on every status change. Returns the unsubscribe function. */
  subscribe(listener: (status: E2EEStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queues a gateway event. Events for other channels are ignored. */
  handle(event: E2EEServerEvent): void {
    if (event.channelId !== this.opts.channelId) return;
    this.enqueue(async () => this.process(event));
  }

  /** Resolves once every event handed in so far has been processed. */
  settled(): Promise<void> {
    return this.queue;
  }

  /**
   * Leaves the call's encryption: this client's own key is dropped and the group is gone, so
   * nothing it sends from here on can be heard, and nothing it receives is played.
   */
  dispose(): void {
    if (this.disposed) return;
    this.leaveKeys();
    this.disposed = true;
    this.listeners.clear();
    this.member?.free();
    this.member = null;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err: unknown) => this.log("event failed", err));
  }

  private async process(event: E2EEServerEvent): Promise<void> {
    if (this.disposed || !this.member) return;
    switch (event.type) {
      case "e2ee_create":
        return this.onCreate(this.member);
      case "e2ee_proposals":
        return this.onProposals(this.member, event);
      case "e2ee_commit":
        return this.onCommit(this.member, event);
      case "e2ee_welcome":
        return this.onWelcome(this.member, event);
      case "e2ee_execute":
        return this.onExecuteEvent(this.member, event.epoch);
    }
  }

  private async onCreate(member: CallMember): Promise<void> {
    // A new group replaces any old one (the old group ended).
    if (member.inGroup) member.leaveGroup();
    try {
      member.createGroup();
    } catch (err) {
      return this.reset(member, "could not create the group", err);
    }
    await this.enterEpoch(member, 0, false);
  }

  private onProposals(member: CallMember, event: Extract<E2EEServerEvent, { type: "e2ee_proposals" }>): void {
    const epoch = member.epoch();
    // Not in a group (joining or resetting), or proposals for an epoch already gone.
    if (epoch === undefined || event.epoch < epoch) return;
    if (event.epoch > epoch) return this.reset(member, `proposals for epoch ${event.epoch} at ${epoch}`);

    const adds = (Array.isArray(event.add) ? event.add : []).map((add) => ({
      userId: typeof add?.userId === "string" ? add.userId : "",
      keyPackage: fromBase64OrEmpty(add?.keyPackage),
    }));
    const removes = (Array.isArray(event.remove) ? event.remove : []).filter((u): u is string => typeof u === "string");
    let out;
    try {
      out = member.commit(adds, removes);
    } catch (err) {
      // Another member can commit; this client's own state is fine.
      return this.log(`could not commit at epoch ${epoch}`, err);
    }
    for (const rejected of out.rejected) this.log(`left ${rejected.userId} out of the commit: ${rejected.reason}`);
    this.send({
      type: "e2ee_commit",
      channelId: this.opts.channelId,
      epoch,
      commit: toBase64(out.commit),
      ...(out.welcome && { welcome: toBase64(out.welcome) }),
    });
  }

  private async onCommit(member: CallMember, event: Extract<E2EEServerEvent, { type: "e2ee_commit" }>): Promise<void> {
    const epoch = member.epoch();
    // Waiting for a welcome: commits to the old group are not ours. Or already applied.
    if (epoch === undefined || event.epoch <= epoch) return;
    if (event.epoch > epoch + 1) return this.reset(member, `commit for epoch ${event.epoch} at ${epoch}`);
    let applied;
    try {
      applied = member.applyCommit(fromBase64(event.commit));
    } catch (err) {
      return this.reset(member, `could not process the commit for epoch ${event.epoch}`, err);
    }
    // Commits go to the members who stay, so this one was not meant for us; ask back in.
    if (applied.removed) return this.reset(member, "a commit removed this client");
    await this.enterEpoch(member, applied.epoch, true);
  }

  private async onWelcome(member: CallMember, event: Extract<E2EEServerEvent, { type: "e2ee_welcome" }>): Promise<void> {
    if (member.inGroup) return this.log(`ignored a welcome for epoch ${event.epoch}: already in the group`);
    let epoch;
    try {
      epoch = member.join(fromBase64(event.welcome));
    } catch (err) {
      return this.reset(member, `could not join from the welcome for epoch ${event.epoch}`, err);
    }
    await this.enterEpoch(member, epoch, true);
  }

  private async onExecuteEvent(member: CallMember, epoch: number): Promise<void> {
    const at = member.epoch();
    // The group executed an epoch this client never entered: it missed a commit, and its own
    // key is one the group has moved on from.
    if (at !== undefined && epoch > at) return this.reset(member, `e2ee_execute for epoch ${epoch} at ${at}`);
    // One for an older epoch than the one held changes nothing: the deadline keeps running.
    await this.execute(member, epoch);
  }

  /**
   * Starts sending with the held keys of `epoch`, on its e2ee_execute or at the deadline: `epoch`
   * becomes X, and the X before it retires.
   */
  private async execute(member: CallMember, epoch: number): Promise<void> {
    const held = this.heldOwnKeys;
    if (!held || held.epoch !== epoch) return;
    this.heldOwnKeys = null;
    try {
      await Promise.all([...held.keys].map(([purpose, key]) => this.opts.keys.setOwnKey(purpose, keyIndex(epoch), key)));
    } catch (err) {
      // Not sending with the group's key is not being heard: start over rather than say otherwise.
      return this.reset(member, `could not send with the key of epoch ${epoch}`, err);
    }
    if (this.disposed) return;
    const now = this.now();
    const previous = this.executed;
    // Frames under the X before go on arriving a moment (members whose execute comes later); but
    // after a shrink it is a key someone who left holds, kept no longer than the shrink allows.
    let until = now + this.schedule.retireAfterMs;
    if (this.shrinkAt !== null) until = Math.min(until, this.shrinkAt + this.schedule.shrinkDeadlineMs);
    this.executed = { epoch, roster: this.newest?.epoch === epoch ? this.newest.roster : [] };
    this.deadlineAt = null;
    this.shrinkAt = null;
    this.clearTimer("deadline");
    this.retiring = previous && previous.epoch !== epoch && until > now ? { epoch: previous.epoch, until } : null;
    this.armRetire();
    await this.publishGroup();
    if (this.disposed) return;
    this.setStatus({ ...this.current, state: "encrypted" });
  }

  /** The epochs whose keys are live: X, the newest epoch, and the X before while it retires. */
  private liveEpochs(): number[] {
    const live = new Set<number>();
    if (this.executed) live.add(this.executed.epoch);
    if (this.newest) live.add(this.newest.epoch);
    if (this.retiring && this.newest?.epoch === this.executed?.epoch) live.add(this.retiring.epoch);
    return [...live].sort((a, b) => a - b);
  }

  /** Tells the sink the group and its live epochs (failures logged, never thrown). */
  private publishGroup(): Promise<void> {
    const newest = this.newest;
    if (!newest) return Promise.resolve();
    return this.tellGroup({ epoch: newest.epoch, members: newest.roster.map((m) => m.userId), liveEpochs: this.liveEpochs() })
      .catch((err: unknown) => this.log(`telling the group of epoch ${newest.epoch} failed`, err));
  }

  /** (Re)sets the deadline timer to fire at `deadlineAt`. */
  private armDeadline(): void {
    this.clearTimer("deadline");
    const at = this.deadlineAt;
    if (at === null) return;
    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = null;
      this.enqueue(async () => {
        const member = this.member;
        const held = this.heldOwnKeys;
        if (this.disposed || !member || !held || this.deadlineAt !== at) return;
        this.log(`no e2ee_execute by the deadline: executing epoch ${held.epoch}`);
        await this.execute(member, held.epoch);
      });
    }, Math.max(0, at - this.now()));
  }

  private armRetire(): void {
    this.clearTimer("retire");
    const retiring = this.retiring;
    if (!retiring) return;
    this.retireTimer = setTimeout(() => {
      this.retireTimer = null;
      this.enqueue(async () => {
        if (this.disposed || this.retiring !== retiring) return;
        this.retiring = null;
        await this.publishGroup();
      });
    }, Math.max(0, retiring.until - this.now()));
  }

  private clearTimer(which: "deadline" | "retire"): void {
    if (which === "deadline") {
      if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    } else {
      if (this.retireTimer) clearTimeout(this.retireTimer);
      this.retireTimer = null;
    }
  }

  /** Installs the keys for a new epoch. `holdOwn`: keep the own key until e2ee_execute. */
  private async enterEpoch(member: CallMember, epoch: number, holdOwn: boolean): Promise<void> {
    const self = this.opts.selfUserId;
    const index = keyIndex(epoch);
    const roster = member.members().map(({ userId, fingerprint }: E2eeMember) => ({ userId, fingerprint }));
    const now = this.now();
    this.newest = { epoch, roster };
    // Entering an epoch keeps X's slots and this one's: the X before goes at once.
    this.retiring = null;
    this.clearTimer("retire");
    if (holdOwn) {
      // Armed by the first epoch after X, never pushed later by the ones after (churn).
      if (this.deadlineAt === null) this.deadlineAt = now + this.schedule.executeDeadlineMs;
      if (this.executed && rosterShrank(this.executed.roster, roster, self, this.selfFingerprint)) {
        if (this.shrinkAt === null) this.shrinkAt = now;
        this.deadlineAt = Math.min(this.deadlineAt, now + this.schedule.shrinkDeadlineMs);
      }
    } else {
      // Creating the group (epoch 0, alone): executed at once.
      this.executed = { epoch, roster };
      this.deadlineAt = null;
      this.shrinkAt = null;
      this.clearTimer("deadline");
    }
    // Who may be heard changes first: someone this epoch removed is not, from now on.
    const grouped = this.publishGroup();
    const installing: (void | Promise<void>)[] = [grouped];
    for (const { userId } of roster) {
      if (userId === self) continue;
      for (const purpose of PURPOSES) installing.push(this.opts.keys.setRemoteKey(purpose, userId, index, member.frameSecret(userId, purpose)));
    }
    const own = new Map(PURPOSES.map((purpose) => [purpose, member.frameSecret(self, purpose)] as const));
    this.resetsInARow = 0;
    const next = { epoch, callCode: member.callCode(), roster };
    // A failed install shows up as frames that don't decrypt; it must not hold up the group.
    await Promise.all(installing.map((p) => Promise.resolve(p).catch((err: unknown) => this.log(`installing a key for epoch ${epoch} failed`, err))));
    if (this.disposed) return;
    if (holdOwn) {
      this.heldOwnKeys = { epoch, keys: own };
      this.armDeadline();
      // Until the first execute this client can hear but not be heard.
      this.setStatus({ ...next, state: this.current.state === "encrypted" ? "encrypted" : "securing" });
      this.send({ type: "e2ee_ready", channelId: this.opts.channelId, epoch });
    } else {
      this.heldOwnKeys = null;
      try {
        await Promise.all([...own].map(([purpose, key]) => this.opts.keys.setOwnKey(purpose, index, key)));
      } catch (err) {
        return this.reset(member, `could not send with the key of epoch ${epoch}`, err);
      }
      if (this.disposed) return;
      this.setStatus({ ...next, state: "encrypted" });
    }
  }

  /** Drops the group and asks the server to take this client out and add it back. */
  private reset(member: CallMember, reason: string, err?: unknown): void {
    this.log(`reset: ${reason}`, err);
    // Out of the group: not heard under the old key while the others move on, and nobody heard.
    this.leaveKeys();
    member.leaveGroup();
    if (this.resetsInARow >= MAX_RESETS_IN_A_ROW) {
      this.setStatus({ ...SECURING, state: "failed" });
      return;
    }
    this.resetsInARow += 1;
    let keyPackage;
    try {
      keyPackage = toBase64(member.keyPackage());
    } catch (keyErr) {
      this.log("could not make a key package", keyErr);
      this.setStatus({ ...SECURING, state: "failed" });
      return;
    }
    this.setStatus(SECURING);
    this.send({ type: "e2ee_reset", channelId: this.opts.channelId, keyPackage });
  }

  /** No group, no own key: this client is out (starting, resetting, failed, leaving). */
  private leaveKeys(): void {
    if (this.disposed) return;
    this.heldOwnKeys = null;
    this.executed = null;
    this.newest = null;
    this.deadlineAt = null;
    this.shrinkAt = null;
    this.retiring = null;
    this.clearTimer("deadline");
    this.clearTimer("retire");
    this.tellGroup(null).catch((err: unknown) => this.log("clearing the group failed", err));
    try {
      void Promise.resolve(this.opts.keys.dropOwnKey?.()).catch((err: unknown) => this.log("dropping the own key failed", err));
    } catch (err) {
      this.log("dropping the own key failed", err);
    }
  }

  private tellGroup(group: FrameGroup | null): Promise<void> {
    try {
      return Promise.resolve(this.opts.keys.setGroup?.(group));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private send(event: E2EEClientEvent): void {
    if (!this.disposed) this.opts.send(event);
  }

  private setStatus(status: E2EEStatus): void {
    this.current = status;
    for (const listener of this.listeners) listener(status);
  }

  private log(msg: string, err?: unknown): void {
    dbg("E2EE", `${this.opts.channelId}: ${msg}`, err instanceof Error ? err.message : err);
  }
}

/** For proposed key packages: anything undecodable becomes empty and is rejected by the core. */
function fromBase64OrEmpty(b64: unknown): Uint8Array {
  if (typeof b64 !== "string") return new Uint8Array();
  try {
    return fromBase64(b64);
  } catch {
    return new Uint8Array();
  }
}
