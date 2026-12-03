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
import type { E2EEClientEvent, E2EEServerEvent } from "@/types/shared.js";
import { dbg } from "@/lib/debug.js";
import { CallMember, type E2eeMember, type E2eePurpose } from "./pkg/flux_e2ee.js";
import { loadE2ee } from "./wasm";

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
  /** The key this client sends with. Sending switches to it as soon as it is set. */
  setOwnKey(purpose: FramePurpose, index: number, key: Uint8Array): void;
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
}

/** Resets in a row without reaching a working epoch before giving up ("failed"). */
const MAX_RESETS_IN_A_ROW = 3;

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
  private resetsInARow = 0;

  constructor(private readonly opts: CallE2EEOptions) {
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.heldOwnKeys = null;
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
        return this.onExecute(event.epoch);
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

  private onExecute(epoch: number): void {
    const held = this.heldOwnKeys;
    if (!held || held.epoch !== epoch) return;
    this.heldOwnKeys = null;
    for (const [purpose, key] of held.keys) this.opts.keys.setOwnKey(purpose, keyIndex(epoch), key);
    this.setStatus({ ...this.current, state: "encrypted" });
  }

  /** Installs the keys for a new epoch. `holdOwn`: keep the own key until e2ee_execute. */
  private async enterEpoch(member: CallMember, epoch: number, holdOwn: boolean): Promise<void> {
    const self = this.opts.selfUserId;
    const index = keyIndex(epoch);
    const roster = member.members().map(({ userId, fingerprint }: E2eeMember) => ({ userId, fingerprint }));
    const installing: (void | Promise<void>)[] = [];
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
      // Until the first execute this client can hear but not be heard.
      this.setStatus({ ...next, state: this.current.state === "encrypted" ? "encrypted" : "securing" });
      this.send({ type: "e2ee_ready", channelId: this.opts.channelId, epoch });
    } else {
      this.heldOwnKeys = null;
      for (const [purpose, key] of own) this.opts.keys.setOwnKey(purpose, index, key);
      this.setStatus({ ...next, state: "encrypted" });
    }
  }

  /** Drops the group and asks the server to take this client out and add it back. */
  private reset(member: CallMember, reason: string, err?: unknown): void {
    this.log(`reset: ${reason}`, err);
    this.heldOwnKeys = null;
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

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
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
