/**
 * Test doubles for the voice stack: just enough of LiveKit and Web Audio for the call lifecycle,
 * the screen room and the playback graph to run in jsdom.
 */
import { vi } from "vitest";
import { resetAudioContext } from "@/lib/audioContext.js";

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

export class FakeParam {
  /** Each value a glide (setTargetAtTime) headed for, to tell a glide from a jump. */
  readonly glides: number[] = [];
  constructor(public value = 1) {}
  setValueAtTime(value: number) {
    this.value = value;
    return this;
  }
  /** A glide arrives at once here: `value` is where the real one is headed. */
  setTargetAtTime(value: number) {
    this.value = value;
    this.glides.push(value);
    return this;
  }
  cancelScheduledValues() {
    return this;
  }
  linearRampToValueAtTime(value: number) {
    this.value = value;
    return this;
  }
  exponentialRampToValueAtTime(value: number) {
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
  private readonly stateListeners = new Set<() => void>();
  close = vi.fn(async () => this.become("closed"));
  resume = vi.fn(async () => this.become("running"));
  suspend = vi.fn(async () => this.become("suspended"));
  /** The output device, as Chromium's context has it ("": the system default). */
  sinkId = "";
  setSinkId = vi.fn(async (sinkId: string) => {
    this.sinkId = sinkId;
  });

  constructor() {
    FakeAudioContext.created.push(this);
  }

  addEventListener(type: string, listener: () => void) {
    if (type === "statechange") this.stateListeners.add(listener);
  }

  private become(state: AudioContextState) {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.stateListeners) listener();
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

/** Fresh Web Audio fakes, and the app's shared AudioContext forgotten so the next use makes one of them. */
export function installMediaFakes() {
  FakeAudioContext.created = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  resetAudioContext();
}

// ── LiveKit ──

export class FakeMediaElement {
  volume = 1;
  srcObject: unknown = {};
  pause = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
}

let nextMediaStream = 1;

export class FakeRemoteTrack {
  readonly element = new FakeMediaElement();
  /** What the e2ee worker names the track by when it reports decrypting it. */
  readonly mediaStreamID = `MS_${nextMediaStream++}`;
  /** The WebRTC receiver, as Chromium has it (WebKit has no jitterBufferTarget). */
  readonly receiver = { jitterBufferTarget: null as number | null };
  /** The Web Audio nodes livekit-client routes the track through (with webAudioMix), as set. */
  plugins: FakeNode[] = [];
  /** The plugins in place when the track was attached (livekit-client builds the route then). */
  pluginsAtAttach: FakeNode[] | null = null;
  constructor(public kind: "audio" | "video" = "audio") {}
  setWebAudioPlugins = vi.fn((nodes: FakeNode[]) => {
    this.plugins = nodes;
  });
  attach = vi.fn(() => {
    this.pluginsAtAttach = [...this.plugins];
    return this.element;
  });
  detach = vi.fn();
}

class FakeLocalParticipant {
  identity = "me";
  name = "Me";
  setAttributes = vi.fn(async (_attributes: Record<string, string>) => {});
}

/**
 * A remote track publication, with its subscription switch. Not subscribed to at first, as in a
 * room joined with `autoSubscribe` off (the screen room).
 */
export class FakeRemotePublication {
  isSubscribed = false;
  isDesired = false;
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
  /** Every publication, video and audio, by track SID. */
  readonly trackPublications = new Map<string, FakeRemotePublication>();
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
  connect = vi.fn(async (_url: string, _token: string, _options?: { autoSubscribe?: boolean }) => {});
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

  /**
   * A screen share audio track arriving. Only a stream the webview watches is subscribed to:
   * `participant` publishes a screen share too, so it is listed and can be watched.
   */
  subscribe(participant: FakeRemoteParticipant, trackSid: string) {
    let audio = participant.trackPublications.get(trackSid);
    if (!audio) {
      const video = new FakeRemotePublication("screen_share", `${trackSid}_video`);
      audio = new FakeRemotePublication("screen_share_audio", trackSid);
      participant.videoTrackPublications.set(video.trackSid, video);
      participant.trackPublications.set(video.trackSid, video);
      participant.trackPublications.set(audio.trackSid, audio);
      this.emit("trackPublished", video, participant);
      this.emit("trackPublished", audio, participant);
    }
    const track = new FakeRemoteTrack("audio");
    this.emit("trackSubscribed", track, audio, participant);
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
      Reconnected: "reconnected",
    },
    Track: {
      Kind: { Audio: "audio", Video: "video" },
      Source: { ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" },
    },
  };
}

/** Every roster handed to known keys (src/lib/e2ee/known-keys.ts), as user ids. */
export const observedRosters: string[][] = [];

/** Stands in for a call's encryption (src/lib/e2ee/call.ts) in the voice store tests. */
export class FakeCallE2EE {
  static created: FakeCallE2EE[] = [];
  readonly handled: unknown[] = [];
  disposed = false;
  readonly status = { state: "securing", epoch: null, callCode: null, roster: [] };
  private readonly listeners = new Set<(status: unknown) => void>();
  constructor(readonly options: { channelId: string; selfUserId: string }) {
    FakeCallE2EE.created.push(this);
  }
  subscribe(listener: (status: unknown) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** The call's encryption status changed, as the real one reports it. */
  emit(status: unknown) {
    for (const listener of this.listeners) listener(status);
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
  knownKeys: () => ({
    KnownKeys: class {
      observe = async (roster: { userId: string }[]) => {
        observedRosters.push(roster.map((m) => m.userId));
        return [];
      };
    },
  }),
  livekitKeys: () => ({
    FluxKeyProvider: class {
      setKey = vi.fn(async () => {});
      retain = vi.fn(async () => {});
    },
  }),
};
