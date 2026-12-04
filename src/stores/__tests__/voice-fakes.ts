/**
 * Test doubles for the voice stack: just enough of LiveKit, Web Audio and MediaStream for the
 * session lifecycle and the audio graph to run in jsdom.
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

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}

// ── MediaStream ──

export class FakeMediaStreamTrack {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  readonly clones: FakeMediaStreamTrack[] = [];
  stop = vi.fn(() => {
    this.readyState = "ended";
  });

  clone(): FakeMediaStreamTrack {
    const copy = new FakeMediaStreamTrack();
    copy.enabled = this.enabled;
    this.clones.push(copy);
    return copy;
  }
}

export class FakeMediaStream {
  constructor(private readonly tracks: FakeMediaStreamTrack[] = []) {}
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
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
  /** Byte sample every analyser reports; 128 is silence. */
  static analyserSample = 128;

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
  setSinkId = vi.fn(async (_sinkId: string) => {});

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

  createMediaStreamSource(mediaStream: FakeMediaStream) {
    const node = Object.assign(new FakeNode(), { mediaStream });
    this.sources.push(node);
    return node;
  }

  createMediaStreamDestination() {
    return Object.assign(new FakeNode(), { stream: new FakeMediaStream([new FakeMediaStreamTrack()]) });
  }

  createAnalyser() {
    return Object.assign(new FakeNode(), {
      fftSize: 2048,
      getByteTimeDomainData: (samples: Uint8Array) => samples.fill(FakeAudioContext.analyserSample),
    });
  }
}

/** True when audio entering `from` reaches `to` through connected nodes. */
export function routesTo(from: FakeNode, to: FakeNode): boolean {
  if (from === to) return true;
  return [...from.outputs].some((next) => routesTo(next, to));
}

export function installMediaFakes() {
  FakeAudioContext.created = [];
  FakeAudioContext.analyserSample = 128;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaStream", FakeMediaStream);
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

export class FakeSender {
  track: unknown = null;
  encodings: { maxBitrate?: number }[] = [{}];
  replaceTrack = vi.fn(async (track: unknown) => {
    this.track = track;
  });
  getParameters = vi.fn(() => ({ encodings: this.encodings.map((e) => ({ ...e })) }));
  setParameters = vi.fn(async (params: { encodings: { maxBitrate?: number }[] }) => {
    this.encodings = params.encodings;
  });
  getStats = vi.fn(async () => new Map<string, unknown>());
}

export class FakeLocalAudioTrack extends Emitter {
  isMuted = false;
  raw = new FakeMediaStreamTrack();
  processed: FakeMediaStreamTrack | null = null;
  processor: unknown = undefined;
  readonly sender = new FakeSender();
  readonly captures: unknown[] = [];

  constructor() {
    super();
    this.sender.track = this.raw;
  }

  get mediaStreamTrack() {
    return this.processed ?? this.raw;
  }

  get mediaStream() {
    return new FakeMediaStream([this.raw]);
  }

  getProcessor() {
    return this.processor;
  }

  setProcessor = vi.fn(async (processor: unknown) => {
    this.processor = processor;
    this.processed = new FakeMediaStreamTrack();
    this.sender.track = this.processed;
    this.emit("trackProcessorUpdate", processor);
  });

  stopProcessor = vi.fn(async () => {
    this.processor = undefined;
    this.processed = null;
    this.sender.track = this.raw;
    this.emit("trackProcessorUpdate");
  });

  restartTrack = vi.fn(async (options: unknown) => {
    this.captures.push(options);
    this.raw.stop();
    this.raw = new FakeMediaStreamTrack();
    this.raw.enabled = !this.isMuted;
    if (this.processor) this.processed = new FakeMediaStreamTrack();
    this.sender.track = this.mediaStreamTrack;
    this.emit("restarted", this);
  });

  setMuted(muted: boolean) {
    this.isMuted = muted;
    this.raw.enabled = !muted;
    this.emit(muted ? "muted" : "unmuted", this);
  }

  stop = vi.fn();
}

interface FakePublication {
  source: string;
  trackSid: string;
  track: FakeLocalAudioTrack;
  audioTrack: FakeLocalAudioTrack;
}

export class FakeLocalParticipant extends Emitter {
  identity = "me";
  name = "Me";
  readonly micTrack = new FakeLocalAudioTrack();
  readonly trackPublications = new Map<string, FakePublication>();
  readonly audioTrackPublications = new Map<string, FakePublication>();
  readonly videoTrackPublications = new Map<string, FakePublication>();
  /** Set to make enabling the microphone fail, e.g. a denied permission. */
  micError: Error | null = null;

  constructor(private readonly room: FakeRoom) {
    super();
  }

  setMicrophoneEnabled = vi.fn(async (enabled: boolean) => {
    if (this.micError) throw this.micError;
    if (enabled && !this.audioTrackPublications.size) {
      const publication = { source: "microphone", trackSid: "TR_mic", track: this.micTrack, audioTrack: this.micTrack };
      this.trackPublications.set(publication.trackSid, publication);
      this.audioTrackPublications.set(publication.trackSid, publication);
      this.room.emit("localTrackPublished", publication, this);
      return publication;
    }
    this.micTrack.setMuted(!enabled);
    return this.audioTrackPublications.get("TR_mic");
  });

  getTrackPublication(source: string) {
    return [...this.trackPublications.values()].find((p) => p.source === source);
  }

  setMetadata = vi.fn(async (_metadata: string) => {});
  setAttributes = vi.fn(async (_attributes: Record<string, string>) => {});
  setScreenShareEnabled = vi.fn(async () => undefined);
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
  audioLevel = 0;
  isMicrophoneEnabled = true;
  metadata: string | undefined = undefined;
  attributes: Record<string, string> = {};
  permissions: { canPublish: boolean } | undefined = undefined;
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
  readonly localParticipant = new FakeLocalParticipant(this);
  readonly remoteParticipants = new Map<string, FakeRemoteParticipant>();
  state = "connected";
  connect = vi.fn(async (_url: string, _token: string) => {});
  disconnect = vi.fn(async () => {});
  switchActiveDevice = vi.fn(async (_kind: string, _deviceId: string) => true);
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

  subscribe(participant: FakeRemoteParticipant, trackSid: string, kind: "audio" | "video" = "audio") {
    const track = new FakeRemoteTrack(kind);
    this.emit("trackSubscribed", track, { trackSid, source: kind === "audio" ? "microphone" : "screen_share", isEncrypted: true }, participant);
    return track;
  }
}

/** What the voice modules import from livekit-client, backed by the fakes above. */
export function fakeLiveKitModule() {
  return {
    Room: FakeRoom,
    isE2EESupported: () => true,
    BaseKeyProvider: class {
      protected onSetEncryptionKey() {}
    },
    ConnectionState: { Connected: "connected", Connecting: "connecting", Disconnected: "disconnected" },
    RoomEvent: {
      Connected: "connected",
      ParticipantConnected: "participantConnected",
      ParticipantDisconnected: "participantDisconnected",
      ParticipantMetadataChanged: "participantMetadataChanged",
      ParticipantAttributesChanged: "participantAttributesChanged",
      TrackMuted: "trackMuted",
      TrackUnmuted: "trackUnmuted",
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      TrackPublished: "trackPublished",
      TrackUnpublished: "trackUnpublished",
      LocalTrackPublished: "localTrackPublished",
      LocalTrackUnpublished: "localTrackUnpublished",
      Disconnected: "disconnected",
    },
    TrackEvent: {
      TrackProcessorUpdate: "trackProcessorUpdate",
      Restarted: "restarted",
      Unmuted: "unmuted",
    },
    Track: {
      Kind: { Audio: "audio", Video: "video" },
      Source: { Microphone: "microphone", ScreenShare: "screen_share", ScreenShareAudio: "screen_share_audio" },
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
  identity: () => ({ loadOrCreateIdentity: async () => ({ bytes: new Uint8Array(32), fingerprint: "f".repeat(32) }) }),
  knownKeys: () => ({ KnownKeys: class { observe = async () => []; } }),
  livekitKeys: () => ({ FluxKeyProvider: class { setKey = vi.fn(async () => {}); } }),
};

/** Counts intervals so a test can assert that everything a session started was stopped. */
export function trackIntervals() {
  const live = new Set<unknown>();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  vi.stubGlobal("setInterval", (handler: () => void, timeout?: number) => {
    const id = realSet(handler, timeout);
    live.add(id);
    return id;
  });
  vi.stubGlobal("clearInterval", (id?: Parameters<typeof clearInterval>[0]) => {
    live.delete(id);
    realClear(id);
  });
  return { live: () => live.size };
}
