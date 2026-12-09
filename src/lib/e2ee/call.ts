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
//   whoever just left still holds. An e2ee_execute that doesn't come within
//   EXECUTE_DEADLINE_MS of the epoch is taken as given: the epoch's own key goes in anyway.
// - The sink hears the group of every epoch (who is in it, this client too) before its keys go
//   in, and null while there is none: only members are heard and shown, and a key nobody in the
//   group may use is destroyed (docs/E2EE.md, "Who is heard").
import type { E2EEClientEvent, E2EEServerEvent } from "@/types/shared.js";
import { dbg } from "@/lib/debug.js";
import { CallMember, type E2eeMember, type E2eePurpose } from "./pkg/flux_e2ee.js";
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
   * The group as of its latest epoch (every member's user id, this client's included), told
   * before that epoch's keys go in; null while there is none (joining, resetting, failed). Only
   * members' frames may be played or shown, and keys nobody in the group may use any more are
   * destroyed: all of a departed member's, and a member's older than the epoch before.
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
  /** How long to wait for e2ee_execute (EXECUTE_DEADLINE_MS); for tests. */
  executeDeadlineMs?: number;
}

/** Resets in a row without reaching a working epoch before giving up ("failed"). */
const MAX_RESETS_IN_A_ROW = 3;

/**
 * How long after entering an epoch this client waits for its e2ee_execute before sending with
 * the epoch's key anyway. The server executes once everyone is ready or 1.5 s after the commit;
 * past that, the group has moved on whatever the server says, and the old key is one a member
 * who just left still has.
 */
const EXECUTE_DEADLINE_MS = 5000;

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
  /** This client's keys for an epoch whose e2ee_execute hasn't come yet. */
  private heldOwnKeys: { epoch: number; keys: Map<FramePurpose, Uint8Array> } | null = null;
  /** Sends with the held keys if their e2ee_execute doesn't come in time. */
  private executeDeadline: ReturnType<typeof setTimeout> | null = null;
  private resetsInARow = 0;

  constructor(private readonly opts: CallE2EEOptions) {
    // Until this client is in a group, it is heard under no key and hears nobody (a client
    // restarted to rejoin may still hold the last call's).
    this.leaveKeys();
    this.enqueue(async () => {
      try {
        await loadE2ee();
        if (this.disposed) return;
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
    await this.execute(member, epoch);
  }

  /** Starts sending with the held keys of `epoch` (its e2ee_execute, or the deadline for it). */
  private async execute(member: CallMember, epoch: number): Promise<void> {
    const held = this.heldOwnKeys;
    if (!held || held.epoch !== epoch) return;
    this.heldOwnKeys = null;
    this.clearExecuteDeadline();
    try {
      await Promise.all([...held.keys].map(([purpose, key]) => this.opts.keys.setOwnKey(purpose, keyIndex(epoch), key)));
    } catch (err) {
      // Not sending with the group's key is not being heard: start over rather than say otherwise.
      return this.reset(member, `could not send with the key of epoch ${epoch}`, err);
    }
    if (this.disposed) return;
    this.setStatus({ ...this.current, state: "encrypted" });
  }

  private armExecuteDeadline(epoch: number): void {
    this.clearExecuteDeadline();
    const ms = this.opts.executeDeadlineMs ?? EXECUTE_DEADLINE_MS;
    this.executeDeadline = setTimeout(() => {
      this.executeDeadline = null;
      this.enqueue(async () => {
        const member = this.member;
        if (this.disposed || !member || this.heldOwnKeys?.epoch !== epoch) return;
        this.log(`no e2ee_execute for epoch ${epoch} in ${ms} ms: sending with its key`);
        await this.execute(member, epoch);
      });
    }, ms);
  }

  private clearExecuteDeadline(): void {
    if (this.executeDeadline) clearTimeout(this.executeDeadline);
    this.executeDeadline = null;
  }

  /** Installs the keys for a new epoch. `holdOwn`: keep the own key until e2ee_execute. */
  private async enterEpoch(member: CallMember, epoch: number, holdOwn: boolean): Promise<void> {
    const self = this.opts.selfUserId;
    const index = keyIndex(epoch);
    const roster = member.members().map(({ userId, fingerprint }: E2eeMember) => ({ userId, fingerprint }));
    // Who may be heard changes first: someone this epoch removed is not, from now on.
    const grouped = this.tellGroup({ epoch, members: roster.map((m) => m.userId) });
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
      this.armExecuteDeadline(epoch);
      // Until the first execute this client can hear but not be heard.
      this.setStatus({ ...next, state: this.current.state === "encrypted" ? "encrypted" : "securing" });
      this.send({ type: "e2ee_ready", channelId: this.opts.channelId, epoch });
    } else {
      this.heldOwnKeys = null;
      this.clearExecuteDeadline();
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
    this.clearExecuteDeadline();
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
