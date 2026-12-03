import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { isTauri } from "@/lib/tauri.js";
import { isPopout } from "@/lib/broadcast.js";

/**
 * The desktop app's native voice engine (crates/flux-voice through src-tauri/src/voice.rs). In
 * the desktop app, voice never touches the webview: the engine captures, processes (echo
 * cancellation, the noise model, gain control), publishes, receives, mixes and plays, and the
 * webview only drives it and shows its state. Screen share is published natively too (`nativeStream`
 * below: hardware capture and encoding); the webview only watches.
 */

/** Native voice runs in the desktop app's main window; pop-outs and browsers use the web path. */
export function isNativeVoice(): boolean {
  return isTauri && !isPopout();
}

export interface NativeParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  muted: boolean;
  deafened: boolean;
}

export interface NativeDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface NativeDeviceList {
  inputs: NativeDevice[];
  outputs: NativeDevice[];
}

interface NativeStreamFormat {
  deviceId: string;
  deviceName: string;
  sampleRate: number;
  channels: number;
  bufferFrames: number | null;
}

interface NativeDeviceStatus {
  input: NativeStreamFormat | null;
  output: NativeStreamFormat | null;
  inputError: string | null;
  outputError: string | null;
  inputFallback: boolean;
  outputFallback: boolean;
  aecDelayMs: number;
}

export interface NativeModel {
  id: string;
  name: string;
  latencyMs: number;
  /** Reference cost per 10 ms frame (bench machine); `processMs` in the stats is this computer's. */
  cpuMs: number;
  description: string;
  available: boolean;
  isDefault: boolean;
  isLight: boolean;
  note: string | null;
}

type NativeConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface NativeStats {
  running: boolean;
  micTest: boolean;
  connection: NativeConnectionState | null;
  inputDbfs: number;
  processedDbfs: number;
  playbackDbfs: number;
  speechProbability: number;
  voiceActive: boolean;
  transmitting: boolean;
  model: string;
  switching: boolean;
  noiseFallback: string | null;
  captureLatencyMs: number;
  processMs: number;
  processMaxMs: number;
  echo: { erlDb: number | null; erleDb: number | null; delayMs: number | null; residualEchoLikelihood: number | null };
  aecDelayMs: number;
  inputLatencyMs: number;
  outputLatencyMs: number;
  playoutBufferMs: number;
  /** The buffer's adaptive target: it follows the jitter of the remote audio. */
  playoutTargetMs: number;
  driftPpm: number;
  /** Times a remote stream ran dry (concealed, not silent), and the audio concealed. */
  playoutUnderruns: number;
  playoutConcealedMs: number;
  /** Audio removed and inserted by time-stretching. */
  playoutTrimmedMs: number;
  playoutInsertedMs: number;
  /** How far ahead of each device callback the mix is rendered. */
  playoutLeadMs: number;
  /** Device callbacks that found nothing rendered. */
  deviceUnderruns: number;
  /** Remote audio pulled on the output device's clock: pulls made, remote streams fed that way. */
  playoutPulls: number;
  pulledSources: number;
  limiterBlocks: number;
  /** Voice gating: the gate is open, times it opened, frames sent as pre-roll. */
  gateOpen: boolean;
  gateOpenings: number;
  prerollFrames: number;
  inputOverflows: number;
  echoReferenceDropped: number;
  framesSent: number;
  sendFailures: number;
  remoteTracks: number;
  devices: NativeDeviceStatus;
}

/**
 * Frame encryption for one participant's audio, as the engine's LiveKit frame cryptor reports it.
 * For ourselves (`isLocal`) it is our sender: `missingKey` means nothing goes out (no key at the
 * send index yet), `unencrypted` that the server would not take an encrypted microphone, so none
 * is sent. For the others it is their microphone: `missingKey` means no key for the index their
 * frames carry, `decryptionFailed` that our key for it does not match theirs, `unencrypted` that
 * they published without encryption, so they are not played. `ok` once frames go through.
 */
export type NativeEncryptionState =
  | "new"
  | "ok"
  | "encryptionFailed"
  | "decryptionFailed"
  | "missingKey"
  | "keyRatcheted"
  | "internalError"
  | "unencrypted";

export interface NativeEncryptionEvent {
  type: "encryption";
  identity: string;
  isLocal: boolean;
  state: NativeEncryptionState;
}

export type NativeVoiceEvent =
  | NativeEncryptionEvent
  | { type: "connection"; state: NativeConnectionState; error: string | null }
  | { type: "participants"; participants: NativeParticipant[] }
  | { type: "speaking"; identities: string[] }
  | { type: "stats"; stats: NativeStats }
  | { type: "devices"; devices: NativeDeviceList; status: NativeDeviceStatus }
  | { type: "model"; model: string; error: string | null; fallback: string | null }
  | NativeStreamEvent;

// ---- The native stream (docs/STREAMING.md) ----

/** Something the native stream can capture. */
export interface NativeStreamTarget {
  /** Opaque: `display:<id>`, `window:<id>` or `app:<pid>`. */
  id: string;
  kind: "display" | "window" | "application";
  /** Display name, window title or application name. */
  name: string;
  /** The owning application, for windows. */
  appName: string | null;
  /** Native size in pixels and the display's refresh rate. */
  width: number;
  height: number;
  refreshHz: number;
}

export type NativeStreamCodec = "av1" | "hevc" | "h264";

/** A hardware encoder this machine has, as measured: largest size and the frame rate there. */
export interface NativeStreamCaps {
  codec: NativeStreamCodec;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
  name: string;
}

/** docs/STREAMING.md, "Quality". Sizes are ceilings: the capture keeps its aspect ratio. */
export type NativeStreamPreset = "source" | "1440p120" | "1440p60" | "1080p120" | "1080p60" | "720p60";

/** Motion holds the frame rate (games, video); Detail holds the resolution (text, code). */
export type NativeStreamMode = "motion" | "detail";

export interface NativeStreamRequest {
  /** LiveKit URL and the `streamToken` from `POST /api/voice/token` with `stream: true`. */
  url: string;
  token: string;
  targetId: string;
  preset: NativeStreamPreset;
  mode: NativeStreamMode;
  /** The best codec every viewer decodes; the engine falls back AV1 -> HEVC -> H.264. */
  codec: NativeStreamCodec;
  /** Capture the target's audio (never Flux's own). */
  audio: boolean;
  cursor?: boolean;
}

export interface NativeStreamInfo {
  /** `<userId>-stream`. */
  identity: string;
  /** The codec published, after any fallback. */
  codec: NativeStreamCodec;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  audio: boolean;
}

export type NativeStreamState = "starting" | "live" | "reconnecting" | "stopped";

/** The stream pipeline once a second: what each stage did and where frames were lost. */
export interface NativeStreamStats {
  state: NativeStreamState;
  codec: string;
  /** What the server negotiated for the video (`video/H265`, `video/H264`). */
  negotiatedCodec: string;
  mode: string;
  captureWidth: number;
  captureHeight: number;
  /** What the encoder runs at now (the resolution rung and frame rate). */
  width: number;
  height: number;
  fps: number;
  captureFps: number;
  repeatFps: number;
  encodedFps: number;
  encodeMs: number;
  encodeMaxMs: number;
  /** Encoded over the last second; the network's target (and its first); the preset's ceiling. */
  bitrateKbps: number;
  targetKbps: number;
  firstTargetKbps: number;
  presetKbps: number;
  encoderKbps: number;
  framesCaptured: number;
  framesRepeated: number;
  framesEncoded: number;
  framesSent: number;
  /** Frames lost, by stage: capture outran the encoder; the encoder; LiveKit's source; WebRTC. */
  droppedQueue: number;
  droppedEncoder: number;
  droppedSend: number;
  droppedWebrtc: number;
  /** Skipped on purpose: Detail mode's lower frame rate; not yet encrypted. */
  skippedRate: number;
  skippedInsecure: number;
  keyframes: number;
  keyframeRequests: number;
  resolutionChanges: number;
  encoderErrors: number;
  audioFramesSent: number;
  rtpFramesEncoded: number;
  rtpFramesSent: number;
  rtpKeyFrames: number;
  packetsSent: number;
  retransmittedPackets: number;
  nackCount: number;
  pliCount: number;
  firCount: number;
  packetSendDelayMs: number;
  rttMs: number;
  fractionLost: number;
  availableOutgoingKbps: number;
  qualityLimitation: string;
}

/**
 * The native stream's notifications on the `voice-event` channel. `streamEncryption` is our own
 * stream sender's frame encryption (`missingKey`: nothing goes out until its key is at the send
 * index; `unencrypted`: the server would not take an encrypted track, so nothing is sent).
 * `streamState` with an error while starting says what it fell back to (another codec).
 */
export type NativeStreamEvent =
  | { type: "streamState"; state: NativeStreamState; error: string | null }
  | { type: "streamStats"; stats: NativeStreamStats }
  | { type: "streamEncryption"; identity: string; state: NativeEncryptionState };

/** A still picture of a target, for the Go Live picker. */
export interface NativeStreamThumbnail {
  id: string;
  width: number;
  height: number;
  /** `data:image/jpeg;base64,...` */
  dataUrl: string;
}

/**
 * The desktop app's native stream: screen share captured and encoded in hardware and published
 * as `<userId>-stream` in the screen room (crates/flux-voice/src/stream.rs). The call drives it
 * through `native-stream.ts`; the Go Live picker chooses what it captures.
 */
export const nativeStream = {
  /** Displays, windows and applications (asks for Screen Recording permission on first use). */
  listTargets: () => invoke<NativeStreamTarget[]>("stream_list_targets"),
  /**
   * Pictures of targets, each inside `maxSize` pixels square (macOS 14+; none on Windows yet,
   * nor for a target that can't be captured). Rejects only when screen capture isn't allowed.
   */
  thumbnails: (ids: string[], maxSize: number) => invoke<NativeStreamThumbnail[]>("stream_thumbnails", { ids, maxSize }),
  /** The hardware encoders, measured (about a second the first time). */
  caps: () => invoke<NativeStreamCaps[]>("stream_caps"),
  /** Set the stream's key and send index first: until then nothing it sends can be decrypted. */
  start: (request: NativeStreamRequest) => invoke<NativeStreamInfo>("stream_start", { request }),
  /** Stops the stream and drops its keys (set them again before the next one). */
  stop: () => invoke<void>("stream_stop"),
  /**
   * Installs a `screen` frame key (32 bytes, docs/E2EE.md) for `identity` in the screen room, for
   * our own sender `<userId>-stream`, at ring index `index` (epoch mod 16).
   */
  setKey: (identity: string, index: number, key: Uint8Array) =>
    invoke<void>("stream_set_key", { identity, index, key: Array.from(key) }),
  /** The stream's sender switches to the key at `index` (on `e2ee_execute`). */
  setSendKeyIndex: (index: number) => invoke<void>("stream_set_send_key_index", { index }),
  /**
   * Moves the running stream to `codec` (docs/STREAMING.md, "Codec choice": a viewer who can't
   * decode the current codec joined, or the last one who couldn't left). The first frame in the
   * new codec is a keyframe. Resolves to the codec now streamed.
   */
  setCodec: (codec: NativeStreamCodec) => invoke<NativeStreamCodec>("stream_set_codec", { codec }),
  stats: () => invoke<NativeStreamStats>("stream_stats"),
  /** Opens System Settings at Screen Recording (macOS), where Flux is allowed to capture. */
  openPermissionSettings: () => invoke<void>("stream_open_permission_settings"),
  /** Subscribes to the stream's notifications alone; resolves to the unsubscribe function. */
  onEvent: (handler: (event: NativeStreamEvent) => void): Promise<() => void> =>
    listen<NativeVoiceEvent>("voice-event", (e) => {
      const t = e.payload.type;
      if (t === "streamState" || t === "streamStats" || t === "streamEncryption") handler(e.payload);
    }),
};

/** Settings the engine takes (any subset). An empty device id means the system default. */
export interface NativeSettings {
  inputDevice: string;
  outputDevice: string;
  noiseModel: string;
  noiseModelManual: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  voiceGating: boolean;
  sensitivity: number;
  micVolume: number;
  speakerVolume: number;
}

export interface NativeJoinRequest {
  url: string;
  token: string;
  bitrate: number;
  dtx: boolean;
  muted: boolean;
  deafened: boolean;
  volumes: Record<string, number>;
}

export const nativeVoice = {
  join: (request: NativeJoinRequest) => invoke<{ identity: string; name: string }>("voice_join", { request }),
  leave: () => invoke<void>("voice_leave"),
  setMuted: (muted: boolean) => invoke<void>("voice_set_muted", { muted }),
  setDeafened: (deafened: boolean) => invoke<void>("voice_set_deafened", { deafened }),
  setParticipantVolume: (identity: string, volume: number) =>
    invoke<void>("voice_set_participant_volume", { identity, volume }),
  setBitrate: (bitrate: number) => invoke<void>("voice_set_bitrate", { bitrate }),
  configure: (settings: Partial<NativeSettings>) => invoke<NativeSettings>("voice_configure", { settings }),
  devices: () => invoke<NativeDeviceList>("voice_devices"),
  models: () => invoke<NativeModel[]>("voice_models"),
  micTest: (enabled: boolean) => invoke<void>("voice_mic_test", { enabled }),
  stats: () => invoke<NativeStats>("voice_stats"),
  /**
   * Installs participant `identity`'s frame key (the 32-byte secret, docs/E2EE.md) at ring index
   * `index` (epoch mod 16), ourselves included, for the current call or the next one; `leave`
   * drops them. Remote keys work at once; our own is sent with only after `setSendKeyIndex`, so
   * install it when the epoch changes and switch on `e2ee_execute`.
   */
  setE2EEKey: (identity: string, index: number, key: Uint8Array) =>
    invoke<void>("voice_set_e2ee_key", { identity, index, key: Array.from(key) }),
  /** Our sender switches to the key at `index`. Until the first call, nothing is sent. */
  setSendKeyIndex: (index: number) => invoke<void>("voice_set_send_key_index", { index }),
  /** Subscribes to the engine's notifications; resolves to the unsubscribe function. */
  onEvent: (handler: (event: NativeVoiceEvent) => void): Promise<() => void> =>
    listen<NativeVoiceEvent>("voice-event", (e) => handler(e.payload)),
  /** Subscribes to frame encryption changes alone; resolves to the unsubscribe function. */
  onEncryption: (handler: (event: NativeEncryptionEvent) => void): Promise<() => void> =>
    listen<NativeVoiceEvent>("voice-event", (e) => {
      if (e.payload.type === "encryption") handler(e.payload);
    }),
};

interface NativeVoiceState {
  /** Latest pipeline snapshot (2 Hz in calls, 10 Hz during the mic test). */
  stats: NativeStats | null;
  devices: NativeDeviceList | null;
  deviceStatus: NativeDeviceStatus | null;
  /** Why the default noise model was replaced, as plain text. */
  modelFallback: string | null;
  modelError: string | null;
  micTest: boolean;
}

/** Native-only state for settings (devices, models, the mic test meter). */
export const useNativeVoiceStore = create<NativeVoiceState>()(() => ({
  stats: null,
  devices: null,
  deviceStatus: null,
  modelFallback: null,
  modelError: null,
  micTest: false,
}));
