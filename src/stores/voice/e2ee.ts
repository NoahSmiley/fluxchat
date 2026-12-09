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
import { KnownKeys } from "@/lib/e2ee/known-keys.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { VerifiedFrames, type FrameGroup } from "@/lib/e2ee/verified-frames.js";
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
 * Where one call's frame keys go, remembering the latest per sender for late arrivals.
 *
 * A member's `screen` key decrypts both of their screen room identities: `<userId>` and
 * `<userId>-stream` (the native stream, docs/STREAMING.md), so every viewer installs it under
 * both. Our own `screen` key goes to the native stream for `<userId>-stream`, installed then
 * switched to on `e2ee_execute` like voice, and installed again whenever a stream starts
 * (stopping one drops its keys).
 */
export class CallKeys implements KeySink {
  /** The latest screen key per screen room identity (ours included), for pop-outs. */
  private readonly screen = new Map<string, { index: number; key: Uint8Array }>();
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
    this.rememberScreen(screenKeyIdentities(this.selfId), index, key);
    // A stream is optional: one that fails to take its key sends nothing anyone can decrypt.
    return this.syncNativeStreamKey();
  }

  /**
   * The group as of its latest epoch: the native engine plays only its members; the screen room
   * and pop-outs show only theirs; and keys nobody in it may use are destroyed, in the engine and
   * in the screen room's provider. Null while there is none: nobody is heard or shown.
   */
  setGroup(group: FrameGroup | null): Promise<void> {
    this.group = group;
    this.screenFrames.setGroup(group);
    const voice = nativeVoice.setE2EEGroup(group && { epoch: group.epoch, members: [...group.members] })
      .catch((e) => dbg("E2EE", "Native group failed", e));
    if (!group) {
      this.broadcastScreenKeys();
      return voice;
    }
    const identities = group.members.flatMap((member) => screenKeyIdentities(member));
    for (const identity of [...this.screen.keys()]) {
      if (!identities.includes(identity)) this.screen.delete(identity);
    }
    this.broadcastScreenKeys();
    return Promise.all([voice, this.screenKeys.retain(group.epoch, identities)]).then(() => {});
  }

  /**
   * Our sending stops (the group reset, failed, or is being joined again): the native engine and
   * stream go back to no key, and the last own screen key is forgotten, so a stream started now
   * waits for the next one.
   */
  dropOwnKey(): Promise<void> {
    this.drops += 1;
    const voice = nativeVoice.clearSendKey().catch((e) => dbg("E2EE", "Native own key drop failed", e));
    for (const identity of screenKeyIdentities(this.selfId)) this.screen.delete(identity);
    this.broadcastScreenKeys();
    this.streamKeys = this.streamKeys.then(() => nativeStream.clearSendKey().catch((e) => dbg("E2EE", "Native stream key drop failed", e)));
    return Promise.all([voice, this.streamKeys]).then(() => {});
  }

  /** Our latest own `screen` key, if the call has given us one. */
  ownScreenKey(): { index: number; key: Uint8Array } | null {
    return this.screen.get(this.selfId) ?? null;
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

  /** Sends every screen key, and the group, to pop-outs (one asked, or something changed). */
  broadcastScreenKeys(): void {
    const keys = [...this.screen].map(([identity, { index, key }]) => ({ identity, index, key: toBase64(key) }));
    const group = this.group && { epoch: this.group.epoch, members: [...this.group.members] };
    broadcastState({ type: "screen-keys", keys, group });
  }

  private rememberScreen(identities: readonly string[], index: number, key: Uint8Array) {
    for (const identity of identities) this.screen.set(identity, { index, key });
    this.broadcastScreenKeys();
  }
}

/** Fingerprints seen per user, across calls. */
const knownKeys = new KnownKeys();

/**
 * One call's encryption: the MLS member, its status in the store, and new-key notices. Restart
 * it whenever the server may have lost this client's place in the group (a gateway reconnect,
 * the server restarting): the server then adds it back as a new joiner.
 */
export class CallEncryption {
  private call: CallE2EE | null = null;
  private stopStatus: (() => void) | null = null;
  private disposed = false;
  private readonly identity = loadOrCreateIdentity();

  constructor(
    readonly channelId: string,
    private readonly selfId: string,
    readonly keys: CallKeys,
    private readonly store: VoiceStore,
  ) {
    store.setState({ e2ee: { state: "securing", epoch: null, callCode: null, roster: [] }, e2eeNewKeys: [] });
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopStatus?.();
    this.call?.dispose();
    this.call = null;
  }

  private onStatus(status: E2EEStatus) {
    if (this.disposed) return;
    this.store.setState({ e2ee: status });
    if (status.roster.length === 0) return;
    void knownKeys.observe(status.roster.filter((m) => m.userId !== this.selfId)).then((fresh) => {
      if (this.disposed || fresh.length === 0) return;
      this.store.setState((s) => ({
        e2eeNewKeys: [...s.e2eeNewKeys.filter((n) => !fresh.some((f) => f.userId === n.userId)), ...fresh],
      }));
    }).catch((e) => dbg("E2EE", "Remembering device keys failed", e));
  }
}
