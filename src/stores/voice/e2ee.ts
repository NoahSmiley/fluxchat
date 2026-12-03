// A call's end-to-end encryption, wired into the app (docs/E2EE.md): the call's MLS member
// (CallE2EE), where its frame keys go, the gateway's e2ee_* events, and the call's status in the
// voice store.
//
// Frame keys go to whatever encrypts that purpose's frames: voice to the native engine in the
// desktop app or to the voice room's key provider in a browser; screen to the screen room's key
// provider, and to a screen-share pop-out over the window channel. The latest key per sender is
// kept so a pop-out that opens mid-call gets them too.
import type { RoomOptions } from "livekit-client";
import type { E2EEServerEvent } from "@/types/shared.js";
import { broadcastState } from "@/lib/broadcast.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";
import { CallE2EE, type E2EEStatus, type FramePurpose, type KeySink } from "@/lib/e2ee/call.js";
import { loadOrCreateIdentity } from "@/lib/e2ee/identity.js";
import { KnownKeys } from "@/lib/e2ee/known-keys.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { nativeVoice } from "./native.js";
import type { VoiceStore } from "./types.js";

type E2EEOptions = NonNullable<RoomOptions["e2ee"]>;

/** Room options that encrypt with `keys`; each room needs its own provider and worker. */
export function encryptedRoom(keys: FluxKeyProvider, workers: Worker[]): E2EEOptions {
  const worker = new Worker(new URL("livekit-client/e2ee-worker", import.meta.url), { type: "module" });
  workers.push(worker);
  return { keyProvider: keys, worker };
}

/** Where one call's frame keys go, remembering the latest per sender for late arrivals. */
export class CallKeys implements KeySink {
  /** The latest screen key per sender (this client included), for pop-outs. */
  private readonly screen = new Map<string, { index: number; key: Uint8Array }>();

  constructor(
    private readonly selfId: string,
    private readonly targets: {
      /** The browser voice room's provider; null when voice runs in the native engine. */
      voice: FluxKeyProvider | null;
      screen: FluxKeyProvider;
    },
  ) {}

  setRemoteKey(purpose: FramePurpose, identity: string, index: number, key: Uint8Array): Promise<void> {
    if (purpose === "voice") {
      return this.targets.voice ? this.targets.voice.setKey(identity, index, key) : nativeVoice.setE2EEKey(identity, index, key);
    }
    this.rememberScreen(identity, index, key);
    return this.targets.screen.setKey(identity, index, key);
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
    } else {
      void this.targets.screen.setKey(this.selfId, index, key);
      this.rememberScreen(this.selfId, index, key);
    }
  }

  /** Sends every screen key to pop-outs (one asked, or a key changed). */
  broadcastScreenKeys(): void {
    const keys = [...this.screen].map(([identity, { index, key }]) => ({ identity, index, key: toBase64(key) }));
    broadcastState({ type: "screen-keys", keys });
  }

  private rememberScreen(identity: string, index: number, key: Uint8Array) {
    this.screen.set(identity, { index, key });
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
