// A call's end-to-end encryption, wired into the app (docs/E2EE.md): the call's MLS member
// (CallE2EE), where its frame keys go, the gateway's e2ee_* events, and the call's status in the
// voice store.
//
// Frame keys go to whatever encrypts that purpose's frames: voice to the native engine in the
// desktop app or to the voice room's key provider in a browser; screen to the screen room's key
// provider (for `<userId>` and `<userId>-stream`), to the native stream (our own, in the desktop
// app), and to a screen-share pop-out over the window channel. The latest key per sender is kept
// so a pop-out that opens mid-call, or a stream that starts mid-call, gets them too.
import type { RoomOptions } from "livekit-client";
import type { E2EEServerEvent } from "@/types/shared.js";
import { broadcastState } from "@/lib/broadcast.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";
import { CallE2EE, type E2EEStatus, type FramePurpose, type KeySink } from "@/lib/e2ee/call.js";
import { loadOrCreateIdentity } from "@/lib/e2ee/identity.js";
import { KnownKeys } from "@/lib/e2ee/known-keys.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { nativeStream, nativeVoice } from "./native.js";
import { screenKeyIdentities, streamIdentity } from "./stream-identity.js";
import type { VoiceStore } from "./types.js";

type E2EEOptions = NonNullable<RoomOptions["e2ee"]>;

/** Room options that encrypt with `keys`; each room needs its own provider and worker. */
export function encryptedRoom(keys: FluxKeyProvider, workers: Worker[]): E2EEOptions {
  const worker = new Worker(new URL("livekit-client/e2ee-worker", import.meta.url), { type: "module" });
  workers.push(worker);
  return { keyProvider: keys, worker };
}

/**
 * Where one call's frame keys go, remembering the latest per sender for late arrivals.
 *
 * A member's `screen` key decrypts both of their screen room identities: `<userId>` (a browser
 * share) and `<userId>-stream` (the desktop app's native stream, docs/STREAMING.md), so every
 * viewer installs it under both. In the desktop app our own `screen` key also goes to the
 * native stream for `<userId>-stream`, installed then switched to on `e2ee_execute` like native
 * voice, and installed again whenever a stream starts (stopping one drops its keys).
 */
export class CallKeys implements KeySink {
  /** The latest screen key per screen room identity (ours included), for pop-outs. */
  private readonly screen = new Map<string, { index: number; key: Uint8Array }>();
  /** The native stream's key changes, one at a time so the last one asked for wins. */
  private streamKeys: Promise<void> = Promise.resolve();

  constructor(
    private readonly selfId: string,
    private readonly targets: {
      /** The browser voice room's provider; null when voice runs in the native engine. */
      voice: FluxKeyProvider | null;
      screen: FluxKeyProvider;
      /** Screen share is published by the native stream (the desktop app). */
      nativeStream?: boolean;
    },
  ) {}

  setRemoteKey(purpose: FramePurpose, identity: string, index: number, key: Uint8Array): Promise<void> {
    if (purpose === "voice") {
      return this.targets.voice ? this.targets.voice.setKey(identity, index, key) : nativeVoice.setE2EEKey(identity, index, key);
    }
    const identities = screenKeyIdentities(identity);
    this.rememberScreen(identities, index, key);
    return Promise.all(identities.map((id) => this.targets.screen.setKey(id, index, key))).then(() => {});
  }

  setOwnKey(purpose: FramePurpose, index: number, key: Uint8Array): void {
    if (purpose === "voice") {
      if (this.targets.voice) {
        // livekit-client starts sending with an own key the moment it is set.
        void this.targets.voice.setKey(this.selfId, index, key);
      } else {
        nativeVoice.setE2EEKey(this.selfId, index, key)
          .then(() => nativeVoice.setSendKeyIndex(index))
          .catch((e) => dbg("E2EE", "Native own key failed", e));
      }
      return;
    }
    // A browser share sends as us; the webview never subscribes to our own native stream, but
    // a pop-out may watch it, so it gets that key as well.
    void this.targets.screen.setKey(this.selfId, index, key);
    this.rememberScreen(screenKeyIdentities(this.selfId), index, key);
    if (this.targets.nativeStream) void this.syncNativeStreamKey();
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

  /** Sends every screen key to pop-outs (one asked, or a key changed). */
  broadcastScreenKeys(): void {
    const keys = [...this.screen].map(([identity, { index, key }]) => ({ identity, index, key: toBase64(key) }));
    broadcastState({ type: "screen-keys", keys });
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

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
