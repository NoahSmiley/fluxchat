import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { HoldKey, InputMode } from "./types.js";

/**
 * The desktop app's native voice engine (crates/flux-voice through src-tauri/src/voice.rs). In
 * the desktop app, voice never touches the webview: the engine captures, processes (echo
 * cancellation, noise suppression, gain control), publishes, receives, mixes and plays, and the
 * webview only drives it and shows its state. Screen share is published natively too (`nativeStream`
 * below: hardware capture and encoding); the webview only watches.
 */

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
}

/**
 * Why noise suppression is off although it is on in settings: its model couldn't load. Calls and
 * the mic test go on without it for the session, or until it is turned off and on again. Running
 * slowly never turns it off.
 */
export type NoiseOffReason = "unavailable";

type NativeConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

/** The engine's pipeline, measured: what settings, the Debug tab and the call readout show of it. */
export interface NativeStats {
  running: boolean;
  micTest: boolean;
  connection: NativeConnectionState | null;
  inputDbfs: number;
  processedDbfs: number;
  speechProbability: number;
  /** The noise model heard now: "dpdfnet2" or "off". */
  model: string;
  switching: boolean;
  noiseOff: NoiseOffReason | null;
  captureLatencyMs: number;
  processMs: number;
  processMaxMs: number;
  echo: { erleDb: number | null; delayMs: number | null };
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
  limiterBlocks: number;
  /** Voice gating: the gate is open, and the times it opened. */
  gateOpen: boolean;
  gateOpenings: number;
  /** The microphone is sent (not muted, deafened, held back by the server or by push to talk). */
  transmitting: boolean;
  inputOverflows: number;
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
 * they published without encryption, so they are not played. `ok` once frames go through. A
 * failure of theirs comes only once their frames have kept failing for 2 s with their microphone
 * live: when they mute, the server's own silence fails to decrypt, and that is not reported. `new`
 * again when their microphone is muted or goes after a problem was reported.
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

interface NativeEncryptionEvent {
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
  /** Whether the microphone is sent, and whether the server took that away, on every change. */
  | { type: "mic"; transmitting: boolean; serverMuted: boolean; serverDeafened: boolean }
  | { type: "stats"; stats: NativeStats }
  | { type: "devices"; devices: NativeDeviceList; status: NativeDeviceStatus }
  | { type: "noise"; off: NoiseOffReason | null }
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
  /** `<userId>-stream` for the signed-in user: any other identity ends the stream. */
  expectedIdentity: string;
  targetId: string;
  preset: NativeStreamPreset;
  mode: NativeStreamMode;
  /** The best codec every viewer decodes; the engine falls back AV1 -> HEVC -> H.264. */
  codec: NativeStreamCodec;
  /** Capture the target's audio (never Flux's own). */
  audio: boolean;
  cursor?: boolean;
  /** The upload each copy of the stream may use from the start, in kbps (absent or 0: no limit). */
  uploadCapKbps?: number;
}

export type NativeStreamState = "starting" | "live" | "reconnecting" | "stopped";

/**
 * The stream pipeline once a second, as far as the stream's details show it. Every rate is
 * measured over the last second; `targetFps` and `fps` are settings (the preset's, the encoder's).
 */
export interface NativeStreamStats {
  codec: string;
  mode: string;
  /** The size frames are captured at now (a window resized changes it): the preset's target. */
  captureWidth: number;
  captureHeight: number;
  /** The preset's frame rate. */
  targetFps: number;
  /** What the encoder runs at now (the resolution rung and its frame rate setting). */
  width: number;
  height: number;
  fps: number;
  /**
   * What holds the stream under its preset: "" nothing, "bandwidth" our upload to the server,
   * "upload" the server's budget over the copies it sends, "encoder" too slow for a bigger size,
   * "drops" the encoder dropped frames, "noEncoder" no session opens at the bigger sizes.
   */
  heldBy: string;
  captureFps: number;
  encodedFps: number;
  /** Frames WebRTC sent, and what went out for them (headers and retransmissions in). */
  sentFps: number;
  sentKbps: number;
  keyframes: number;
  encodeMs: number;
  encodeMaxMs: number;
  /** Encoded over the last second, and the network's target. */
  bitrateKbps: number;
  targetKbps: number;
  /** Frames lost, by stage: capture outran the encoder; the encoder; LiveKit's source; WebRTC. */
  droppedQueue: number;
  droppedEncoder: number;
  droppedSend: number;
  droppedWebrtc: number;
  packetSendDelayMs: number;
  rttMs: number;
  fractionLost: number;
  qualityLimitation: string;
  /** The lower simulcast layer for slow connections (0 wide without one): frames and kbps sent. */
  lowWidth: number;
  lowHeight: number;
  lowFps: number;
  lowKbps: number;
  lowTargetKbps: number;
  lowLost: number;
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
interface NativeStreamThumbnail {
  id: string;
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
  /**
   * Set the stream's key and send index first: until then nothing it sends can be decrypted.
   * Resolves to the codec published, after any fallback.
   */
  start: (request: NativeStreamRequest) => invoke<{ codec: NativeStreamCodec }>("stream_start", { request }),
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
  /** The stream's sender goes back to no key: nothing it sends can be decrypted until `setSendKeyIndex`. */
  clearSendKey: () => invoke<void>("stream_clear_send_key"),
  /**
   * Moves the running stream to `codec` (docs/STREAMING.md, "Codec choice": a viewer who can't
   * decode the current codec joined, or the last one who couldn't left). The first frame in the
   * new codec is a keyframe. Resolves to the codec now streamed.
   */
  setCodec: (codec: NativeStreamCodec) => invoke<NativeStreamCodec>("stream_set_codec", { codec }),
  /**
   * The upload each copy of the running stream may use, in kbps (0: no limit; docs/STREAMING.md,
   * "Upload"). The encoder holds under it within a frame.
   */
  setUploadCap: (kbps: number) => invoke<void>("stream_set_upload_cap", { kbps }),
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
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  voiceGating: boolean;
  sensitivity: number;
  micVolume: number;
  speakerVolume: number;
  inputMode: InputMode;
  /** The push-to-talk sounds the engine plays in calls as a hold key opens and closes the microphone. */
  pushToTalkOnSound: boolean;
  pushToTalkOffSound: boolean;
}

export interface NativeJoinRequest {
  url: string;
  token: string;
  /** The signed-in user's id: any other identity in the room ends the call. */
  expectedIdentity: string;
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
  /** The bound hold key, as the app window saw it (the global hook tells the engine itself). */
  setHold: (key: HoldKey, down: boolean) => invoke<void>("voice_set_hold", { key, down }),
  setDeafened: (deafened: boolean) => invoke<void>("voice_set_deafened", { deafened }),
  setParticipantVolume: (identity: string, volume: number) =>
    invoke<void>("voice_set_participant_volume", { identity, volume }),
  setBitrate: (bitrate: number) => invoke<void>("voice_set_bitrate", { bitrate }),
  configure: (settings: Partial<NativeSettings>) => invoke<NativeSettings>("voice_configure", { settings }),
  devices: () => invoke<NativeDeviceList>("voice_devices"),
  micTest: (enabled: boolean) => invoke<void>("voice_mic_test", { enabled }),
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
  /**
   * The call's group as of its latest epoch (every member's user id, ours included) and its live
   * epochs (docs/E2EE.md, "The key schedule"), or null while there is none (joining, resetting,
   * failed). Only members are played; every key outside a live epoch's slot, and every key of a
   * non-member, is overwritten with random bytes. Kept, like the keys, until `leave`.
   */
  setE2EEGroup: (group: { epoch: number; members: string[]; liveEpochs: number[] } | null) => invoke<void>("voice_set_e2ee_group", { group }),
  /** Our sender goes back to no key: nothing is sent until `setSendKeyIndex` again. */
  clearSendKey: () => invoke<void>("voice_clear_send_key"),
  /** Subscribes to the engine's notifications; resolves to the unsubscribe function. */
  onEvent: (handler: (event: NativeVoiceEvent) => void): Promise<() => void> =>
    listen<NativeVoiceEvent>("voice-event", (e) => handler(e.payload)),
};

interface NativeVoiceState {
  /** Latest pipeline snapshot (2 Hz in calls, 10 Hz during the mic test). */
  stats: NativeStats | null;
  devices: NativeDeviceList | null;
  deviceStatus: NativeDeviceStatus | null;
  noiseOff: NoiseOffReason | null;
  /** The notice that noise suppression is off, shown until dismissed. */
  noiseNotice: NoiseOffReason | null;
  /** The notice was given: once a run, the first time a call or the mic test goes on without it. */
  noiseNoticed: boolean;
  /** Turning noise suppression on or off failed. */
  noiseError: string | null;
  micTest: boolean;
}

/** Native-only state for settings (devices, noise suppression, the mic test meter). */
export const useNativeVoiceStore = create<NativeVoiceState>()(() => ({
  stats: null,
  devices: null,
  deviceStatus: null,
  noiseOff: null,
  noiseNotice: null,
  noiseNoticed: false,
  noiseError: null,
  micTest: false,
}));
