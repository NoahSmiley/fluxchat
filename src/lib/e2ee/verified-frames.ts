import { DECRYPTED_MESSAGE } from "./worker-patch.js";

/** LiveKit's key ring: a frame key's index is its epoch mod this. */
const KEY_RING_SIZE = 16;

/**
 * The call's group as a room's viewers need it: its newest epoch, who is in it (user ids, us too),
 * and the epochs whose keys are live (docs/E2EE.md, "The key schedule": the executed epoch, the
 * newest, and the one executed before while it retires; never more than two).
 */
export interface FrameGroup {
  epoch: number;
  members: readonly string[];
  liveEpochs: readonly number[];
}

/** The ring slots of `group`'s live epochs. */
export function liveIndices(group: Pick<FrameGroup, "liveEpochs">): number[] {
  return [...new Set(group.liveEpochs.map((epoch) => epoch % KEY_RING_SIZE))];
}

interface Decrypted {
  identity: string;
  keyIndex: number;
}

/**
 * Which remote tracks of one encrypted room may be shown or played (docs/E2EE.md, "Screen share in
 * the webview"): a track whose frames the room's worker has decrypted, under the key of one of
 * the group's live epochs ("The key schedule"), from a member of the group. Nothing else counts: not the server's word that a track is encrypted, not
 * a frame that reached the decoder some other way (the worker patch, src/lib/e2ee/worker-patch.ts,
 * drops anything that doesn't decrypt, and reports what does). A room with no group yet, a
 * worker that never reports, or a sender who isn't a member: nothing is verified.
 *
 * `senderOf` maps a room identity to the member it speaks for (in the screen room `<userId>` and
 * the native stream's `<userId>-stream`); anything it doesn't map stands for itself, so a viewer
 * identity never passes as a member.
 */
export class VerifiedFrames {
  private readonly decrypted = new Map<string, Decrypted>();
  private group: { epoch: number; members: Set<string>; live: Set<number> } | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly senderOf: (identity: string) => string = (identity) => identity) {}

  /** Listens to a room's e2ee worker for what it decrypts. */
  watch(worker: Pick<Worker, "addEventListener">): void {
    worker.addEventListener("message", (event) => {
      const message = (event as MessageEvent).data as { kind?: unknown; data?: Record<string, unknown> } | null;
      if (message?.kind !== DECRYPTED_MESSAGE || !message.data) return;
      const { participantIdentity, trackId, keyIndex } = message.data;
      if (typeof participantIdentity !== "string" || typeof trackId !== "string" || typeof keyIndex !== "number") return;
      this.noteDecrypted(participantIdentity, trackId, keyIndex);
    });
  }

  /** The worker decrypted a frame of `trackId` from `identity` under the key at `keyIndex`. */
  noteDecrypted(identity: string, trackId: string, keyIndex: number): void {
    const before = this.decrypted.get(trackId);
    if (before?.identity === identity && before.keyIndex === keyIndex) return;
    this.decrypted.set(trackId, { identity, keyIndex });
    this.changed();
  }

  /** The group as of its latest epoch; null while there is none (joining, resetting, failed). */
  setGroup(group: FrameGroup | null): void {
    this.group = group && { epoch: group.epoch, members: new Set(group.members), live: new Set(liveIndices(group)) };
    this.changed();
  }

  /** Whether `identity` is a member of the group, through `senderOf`. */
  isMember(identity: string): boolean {
    return !!this.group?.members.has(this.senderOf(identity));
  }

  /**
   * Whether the track `trackId` (a remote track's `mediaStreamID`) of `identity` may be shown or
   * played now.
   */
  isVerified(identity: string, trackId: string): boolean {
    const group = this.group;
    const decrypted = this.decrypted.get(trackId);
    if (!group || !decrypted || decrypted.identity !== identity) return false;
    if (!group.members.has(this.senderOf(identity))) return false;
    return group.live.has(decrypted.keyIndex);
  }

  /** A track was unsubscribed: what it decrypted no longer says anything. */
  forgetTrack(trackId: string): void {
    if (this.decrypted.delete(trackId)) this.changed();
  }

  /** Calls `listener` whenever what is verified may have changed. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** The verified tracks of each encrypted room the app has open. */
const byRoom = new WeakMap<object, VerifiedFrames>();

export function registerVerifiedFrames(room: object, verified: VerifiedFrames): void {
  byRoom.set(room, verified);
}

/** The room's verified tracks; none for a room that was never registered (nothing is shown). */
export function verifiedFramesOf(room: object): VerifiedFrames | null {
  return byRoom.get(room) ?? null;
}
