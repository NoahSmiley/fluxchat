/**
 * Test doubles for the voice stack: just enough of LiveKit and Web Audio for the call lifecycle,
 * the screen room and the playback graph to run in jsdom.
 */
import { vi } from "vitest";

type Listener = (...args: unknown[]) => void;

export class Emitter {
  private readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }

  off(event: string, listener: Listener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  removeAllListeners() {
    this.listeners.clear();
    return this;
  }
}

// ── Web Audio ──

class FakeParam {
  constructor(public value = 1) {}
  setValueAtTime(value: number) {
    this.value = value;
    return this;
  }
  linearRampToValueAtTime(value: number) {
    this.value = value;
    return this;
  }
}

export class FakeNode {
  readonly outputs = new Set<FakeNode>();
  connect<T extends FakeNode>(node: T): T {
    this.outputs.add(node);
    return node;
  }
  disconnect = vi.fn(() => this.outputs.clear());
}

export class FakeGain extends FakeNode {
  gain = new FakeParam();
}

export class FakeAudioContext {
  static created: FakeAudioContext[] = [];

  state: AudioContextState = "running";
  currentTime = 0;
  readonly destination = new FakeNode();
  readonly sources: FakeNode[] = [];
  close = vi.fn(async () => {
    this.state = "closed";
  });
  resume = vi.fn(async () => {
    this.state = "running";
  });

  constructor() {
    FakeAudioContext.created.push(this);
  }

  createGain() {
    return new FakeGain();
  }

  createMediaElementSource(mediaElement: unknown) {
    const node = Object.assign(new FakeNode(), { mediaElement });
    this.sources.push(node);
    return node;
  }
}

/** True when audio entering `from` reaches `to` through connected nodes. */
export function routesTo(from: FakeNode, to: FakeNode): boolean {
  if (from === to) return true;
  return [...from.outputs].some((next) => routesTo(next, to));
}

export function installMediaFakes() {
  FakeAudioContext.created = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
}

// ── LiveKit ──

export class FakeMediaElement {
  volume = 1;
  srcObject: unknown = {};
  pause = vi.fn();
}

export class FakeRemoteTrack {
  readonly element = new FakeMediaElement();
  /** The WebRTC receiver, as Chromium has it (WebKit has no jitterBufferTarget). */
  readonly receiver = { jitterBufferTarget: null as number | null };
  constructor(public kind: "audio" | "video" = "audio") {}
  attach = vi.fn(() => this.element);
  detach = vi.fn();
}

class FakeLocalParticipant {
  identity = "me";
  name = "Me";
  setAttributes = vi.fn(async (_attributes: Record<string, string>) => {});
}

/** A remote track publication, with the subscription switch the webview uses on our own stream. */
export class FakeRemotePublication {
  isSubscribed = true;
  isDesired = true;
  setSubscribed = vi.fn((subscribed: boolean) => {
    this.isSubscribed = subscribed;
    this.isDesired = subscribed;
  });
  constructor(public source: string, public trackSid: string, public isEncrypted = true) {}
}

export class FakeRemoteParticipant {
  attributes: Record<string, string> = {};
  name: string | undefined;
  readonly videoTrackPublications = new Map<string, { source: string; isEncrypted?: boolean }>();
  constructor(public identity: string, name?: string) {
    this.name = name ?? identity;
  }
}

export class FakeRoom extends Emitter {
  static created: FakeRoom[] = [];
  /** Lets a test configure each room as the code under test creates it. */
  static onCreate: ((room: FakeRoom) => void) | null = null;
  readonly localParticipant = new FakeLocalParticipant();
  readonly remoteParticipants = new Map<string, FakeRemoteParticipant>();
  state = "connected";
  connect = vi.fn(async (_url: string, _token: string) => {});
  disconnect = vi.fn(async () => {});
  setE2EEEnabled = vi.fn(async (_enabled: boolean) => {});

  constructor(public readonly options: Record<string, unknown> = {}) {
    super();
    FakeRoom.created.push(this);
    FakeRoom.onCreate?.(this);
  }

  addRemote(identity: string): FakeRemoteParticipant {
    const participant = new FakeRemoteParticipant(identity);
    this.remoteParticipants.set(identity, participant);
    this.emit("participantConnected", participant);
    return participant;
  }

  /** A screen share audio track arriving. */
  subscribe(participant: FakeRemoteParticipant, trackSid: string) {
    const track = new FakeRemoteTrack("audio");
    this.emit("trackSubscribed", track, { trackSid, source: "screen_share_audio", isEncrypted: true }, participant);
    return track;
  }
}

/** What the voice modules import from livekit-client, backed by the fakes above. */
export function fakeLiveKitModule() {
  return {
    Room: FakeRoom,
    BaseKeyProvider: class {
      protected onSetEncryptionKey() {}
    },
    ConnectionState: { Connected: "connected", Connecting: "connecting", Disconnected: "disconnected" },
    RoomEvent: {
      Connected: "connected",
      ParticipantConnected: "participantConnected",
      ParticipantDisconnected: "participantDisconnected",
      ParticipantAttributesChanged: "participantAttributesChanged",
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      TrackPublished: "trackPublished",
      TrackUnpublished: "trackUnpublished",
      Disconnected: "disconnected",
    },
    Track: {
      Kind: { Audio: "audio", Video: "video" },
      Source: { ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" },
    },
  };
}

/** Stands in for a call's encryption (src/lib/e2ee/call.ts) in the voice store tests. */
export class FakeCallE2EE {
  static created: FakeCallE2EE[] = [];
  readonly handled: unknown[] = [];
  disposed = false;
  readonly status = { state: "securing", epoch: null, callCode: null, roster: [] };
  constructor(readonly options: { channelId: string; selfUserId: string }) {
    FakeCallE2EE.created.push(this);
  }
  subscribe() {
    return () => {};
  }
  handle(event: unknown) {
    this.handled.push(event);
  }
  dispose() {
    this.disposed = true;
  }
}

/** The modules a voice session's encryption imports, faked (vi.mock factories). */
export const fakeE2EEModules = {
  call: () => ({ CallE2EE: FakeCallE2EE }),
  identity: () => ({ loadOrCreateIdentity: async () => ({ bytes: new Uint8Array(32) }) }),
  knownKeys: () => ({ KnownKeys: class { observe = async () => []; } }),
  livekitKeys: () => ({ FluxKeyProvider: class { setKey = vi.fn(async () => {}); } }),
};
