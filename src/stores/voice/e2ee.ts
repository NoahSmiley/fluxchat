// A call's end-to-end encryption, wired into the app (docs/E2EE.md): the call's MLS member
// (CallE2EE), where its frame keys go, the gateway's e2ee_* events, and the call's status in the
// voice store.
//
// Frame keys go to whatever encrypts or decrypts that purpose's frames: voice to the native
// engine; screen to the screen room's key provider (for `<userId>` and `<userId>-stream`), to the
// native stream (our own), and to a screen-share pop-out over the window channel. The latest key
// per sender is kept so a pop-out that opens mid-call, or a stream that starts mid-call, gets them
// too. The group of every epoch goes to the same places: only its members are heard (the native
// engine) and shown (the screen room's verified tracks, the pop-out's), and keys nobody in it may
// use are destroyed.
import type { RoomOptions } from "livekit-client";
import type { E2EEServerEvent } from "@/types/shared.js";
import { broadcastState } from "@/lib/broadcast.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";
import { CallE2EE, type E2EEStatus, type FramePurpose, type KeySink } from "@/lib/e2ee/call.js";
import { toBase64 } from "@/lib/e2ee/base64.js";
import { loadOrCreateIdentity } from "@/lib/e2ee/identity.js";
import { HiddenHolders, type HolderFlag } from "@/lib/e2ee/hidden-holders.js";
import { KnownKeys } from "@/lib/e2ee/known-keys.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { VerifiedFrames, liveIndices, type FrameGroup } from "@/lib/e2ee/verified-frames.js";
import { nativeStream, nativeVoice } from "./native.js";
import { screenKeyIdentities, screenSenderOf, streamIdentity } from "./stream-identity.js";
import type { VoiceStore } from "./types.js";

type E2EEOptions = NonNullable<RoomOptions["e2ee"]>;

/**
 * Room options that decrypt with `keys`; each room needs its own provider and worker. The worker
 * is livekit-client's, patched as it is bundled (src/lib/e2ee/worker-patch.ts): it decrypts every
 * remote frame whatever the server says, and tells `verified` what it decrypted.
 */
export function encryptedRoom(keys: FluxKeyProvider, workers: Worker[], verified: VerifiedFrames): E2EEOptions {
  const worker = new Worker(new URL("livekit-client/e2ee-worker", import.meta.url), { type: "module" });
  verified.watch(worker);
  workers.push(worker);
  return { keyProvider: keys, worker };
}

/** What may be shown and played in a screen room: a member's own tracks, or their native stream's. */
export function screenRoomFrames(): VerifiedFrames {
  return new VerifiedFrames(screenSenderOf);
}

/**
 * Where one call's frame keys go, remembering each sender's live keys for late arrivals.
 *
 * A member's `screen` key decrypts both of their screen room identities: `<userId>` and
 * `<userId>-stream` (the native stream, docs/STREAMING.md), so every viewer installs it under
 * both. Our own `screen` key goes to the native stream for `<userId>-stream`, installed then
 * switched to on `e2ee_execute` like voice, and installed again whenever a stream starts
 * (stopping one drops its keys).
 */
export class CallKeys implements KeySink {
  /** Each screen room identity's keys (ours included) by ring slot, the live ones only, for pop-outs. */
  private readonly screen = new Map<string, Map<number, Uint8Array>>();
  /** Our own latest `screen` key, for the native stream. */
  private ownScreen: { index: number; key: Uint8Array } | null = null;
  /** The group as of its latest epoch, for pop-outs. */
  private group: FrameGroup | null = null;
  /** The native stream's key changes, one at a time so the last one asked for wins. */
  private streamKeys: Promise<void> = Promise.resolve();
  /** Counts own-key drops, so a voice key still being installed when one comes isn't sent with. */
  private drops = 0;

  constructor(
    private readonly selfId: string,
    private readonly screenKeys: FluxKeyProvider,
    private readonly screenFrames: VerifiedFrames,
  ) {}

  setRemoteKey(purpose: FramePurpose, identity: string, index: number, key: Uint8Array): Promise<void> {
    if (purpose === "voice") return nativeVoice.setE2EEKey(identity, index, key);
    const identities = screenKeyIdentities(identity);
    this.rememberScreen(identities, index, key);
    return Promise.all(identities.map((id) => this.screenKeys.setKey(id, index, key))).then(() => {});
  }

  setOwnKey(purpose: FramePurpose, index: number, key: Uint8Array): Promise<void> {
    if (purpose === "voice") {
      // Installing takes a moment (PBKDF2): a drop meanwhile wins, and the sender stays on no key.
      const drops = this.drops;
      return nativeVoice.setE2EEKey(this.selfId, index, key).then(() => {
        if (this.drops === drops) return nativeVoice.setSendKeyIndex(index);
      });
    }
    // The webview never subscribes to our own native stream, but a pop-out may watch it.
    this.ownScreen = { index, key };
    this.rememberScreen(screenKeyIdentities(this.selfId), index, key);
    // A stream is optional: one that fails to take its key sends nothing anyone can decrypt.
    return this.syncNativeStreamKey();
  }

  /**
   * The group and its live epochs (docs/E2EE.md, "The key schedule"): the native engine plays
   * only its members; the screen room and pop-outs show only theirs, decrypted under a live
   * epoch's key; and every other key is destroyed, in the engine and in the screen room's
   * provider. Null while there is none: nobody is heard or shown.
   */
  setGroup(group: FrameGroup | null): Promise<void> {
    this.group = group;
    this.screenFrames.setGroup(group);
    const voice = nativeVoice
      .setE2EEGroup(group && { epoch: group.epoch, members: [...group.members], liveEpochs: [...group.liveEpochs] })
      .catch((e) => dbg("E2EE", "Native group failed", e));
    if (!group) {
      this.broadcastScreenKeys();
      return voice;
    }
    const identities = group.members.flatMap((member) => screenKeyIdentities(member));
    const live = new Set(liveIndices(group));
    for (const [identity, slots] of [...this.screen]) {
      if (!identities.includes(identity)) {
        this.screen.delete(identity);
        continue;
      }
      for (const index of [...slots.keys()]) if (!live.has(index)) slots.delete(index);
      if (slots.size === 0) this.screen.delete(identity);
    }
    this.broadcastScreenKeys();
    return Promise.all([voice, this.screenKeys.retain(group.liveEpochs, identities)]).then(() => {});
  }

  /**
   * Our sending stops (the group reset, failed, or is being joined again): the native engine and
   * stream go back to no key, and our own screen keys are forgotten, so a stream started now
   * waits for the next one.
   */
  dropOwnKey(): Promise<void> {
    this.drops += 1;
    const voice = nativeVoice.clearSendKey().catch((e) => dbg("E2EE", "Native own key drop failed", e));
    this.ownScreen = null;
    for (const identity of screenKeyIdentities(this.selfId)) this.screen.delete(identity);
    this.broadcastScreenKeys();
    this.streamKeys = this.streamKeys.then(() => nativeStream.clearSendKey().catch((e) => dbg("E2EE", "Native stream key drop failed", e)));
    return Promise.all([voice, this.streamKeys]).then(() => {});
  }

  /** Our latest own `screen` key, if the call has given us one. */
  ownScreenKey(): { index: number; key: Uint8Array } | null {
    return this.ownScreen;
  }

  /**
   * Installs our latest own `screen` key into the native stream for `<userId>-stream` and sends
   * with it. Calls run in order and each takes the key current when it runs, so the stream
   * always ends on the newest key.
   */
  syncNativeStreamKey(): Promise<void> {
    this.streamKeys = this.streamKeys.then(async () => {
      const own = this.ownScreenKey();
      if (!own) return;
      try {
        await nativeStream.setKey(streamIdentity(this.selfId), own.index, own.key);
        await nativeStream.setSendKeyIndex(own.index);
      } catch (e) {
        dbg("E2EE", "Native stream key failed", e);
      }
    });
    return this.streamKeys;
  }

  /** Sends every live screen key, and the group, to pop-outs (one asked, or something changed). */
  broadcastScreenKeys(): void {
    const keys = [...this.screen].flatMap(([identity, slots]) =>
      [...slots].map(([index, key]) => ({ identity, index, key: toBase64(key) })));
    const group = this.group && { epoch: this.group.epoch, members: [...this.group.members], liveEpochs: [...this.group.liveEpochs] };
    broadcastState({ type: "screen-keys", keys, group });
  }

  private rememberScreen(identities: readonly string[], index: number, key: Uint8Array) {
    for (const identity of identities) {
      let slots = this.screen.get(identity);
      if (!slots) this.screen.set(identity, (slots = new Map()));
      slots.set(index, key);
    }
    this.broadcastScreenKeys();
  }
}

/** Fingerprints seen per user, across calls. */
const knownKeys = new KnownKeys();

/**
 * One call's encryption: the MLS member, its status in the store, hidden-holder warnings and
 * new-key notices. Restart it whenever the server may have lost this client's place in the group
 * (a gateway reconnect, the server restarting): the server then adds it back as a new joiner.
 * The warnings outlast a restart: they hold until acknowledged.
 */
export class CallEncryption {
  private call: CallE2EE | null = null;
  private stopStatus: (() => void) | null = null;
  private readonly stopStore: () => void;
  private disposed = false;
  private readonly identity = loadOrCreateIdentity();
  private readonly holders: HiddenHolders;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  /** The holders last handed to known keys, so the same roster isn't looked up again. */
  private observed = "";

  constructor(
    readonly channelId: string,
    private readonly selfId: string,
    readonly keys: CallKeys,
    private readonly store: VoiceStore,
  ) {
    this.holders = new HiddenHolders(selfId);
    store.setState({ e2ee: { state: "securing", epoch: null, callCode: null, roster: [] }, e2eeNewKeys: [], e2eeFlags: [] });
    // Who the call shows changes the hidden holders as much as the roster does.
    this.stopStore = store.subscribe((s, prev) => {
      if (s.participants !== prev.participants || s.channelParticipants !== prev.channelParticipants) this.checkHolders();
    });
  }

  /** Joins (or rejoins) the call's group. Call after the gateway has heard the voice join. */
  async start(): Promise<void> {
    this.call?.dispose();
    this.stopStatus?.();
    this.call = null;
    let identity;
    try {
      identity = await this.identity;
    } catch (e) {
      dbg("E2EE", "No device key; the call can't be encrypted", e);
      this.store.setState({ e2ee: { state: "failed", epoch: null, callCode: null, roster: [] } });
      return;
    }
    if (this.disposed) return;
    const call = new CallE2EE({
      channelId: this.channelId,
      selfUserId: this.selfId,
      identity: identity.bytes,
      send: (event) => gateway.send(event),
      keys: this.keys,
    });
    this.call = call;
    this.stopStatus = call.subscribe((status) => this.onStatus(status));
    this.onStatus(call.status);
  }

  handle(event: E2EEServerEvent): void {
    this.call?.handle(event);
  }

  /** The person saw the warning: clears the holders that are no longer hidden or duplicated. */
  acknowledgeFlags(): void {
    if (this.disposed) return;
    const roster = this.store.getState().e2ee?.roster ?? [];
    this.store.setState({ e2eeFlags: this.holders.acknowledge(roster, this.occupants()) });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopStatus?.();
    this.stopStore();
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.call?.dispose();
    this.call = null;
  }

  /** Who the call shows: its tiles, and the gateway's occupants of the channel. */
  private occupants(): Set<string> {
    const { participants, channelParticipants } = this.store.getState();
    return new Set([...participants.map((p) => p.userId), ...(channelParticipants[this.channelId] ?? []).map((p) => p.userId)]);
  }

  private onStatus(status: E2EEStatus) {
    if (this.disposed) return;
    this.store.setState({ e2ee: status });
    this.checkHolders();
  }

  /** A check (docs/E2EE.md, "Hidden holders"), then what known keys may remember. */
  private checkHolders() {
    if (this.disposed) return;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    const roster = this.store.getState().e2ee?.roster ?? [];
    const occupants = this.occupants();
    const now = Date.now();
    const flags = this.holders.check(roster, occupants, now);
    if (!sameFlags(flags, this.store.getState().e2eeFlags)) this.store.setState({ e2eeFlags: flags });
    const next = this.holders.nextCheckAt();
    if (next !== null) this.checkTimer = setTimeout(() => this.checkHolders(), Math.max(0, next - now));

    // Only someone the call shows, and who isn't flagged, is remembered as on that device key:
    // a hidden holder's key must never become a known one for the user id it came under.
    const remember = roster.filter((m) => m.userId !== this.selfId && occupants.has(m.userId) && !this.holders.isFlagged(m.userId));
    const key = remember.map((m) => `${m.userId}:${m.fingerprint}`).sort().join(",");
    if (!key || key === this.observed) return;
    this.observed = key;
    void knownKeys.observe(remember).then((fresh) => {
      if (this.disposed || fresh.length === 0) return;
      this.store.setState((s) => ({
        e2eeNewKeys: [...s.e2eeNewKeys.filter((n) => !fresh.some((f) => f.userId === n.userId)), ...fresh],
      }));
    }).catch((e) => dbg("E2EE", "Remembering device keys failed", e));
  }
}

function sameFlags(a: readonly HolderFlag[], b: readonly HolderFlag[]): boolean {
  return a.length === b.length && a.every((f, i) => f.userId === b[i].userId && f.reason === b[i].reason);
}
