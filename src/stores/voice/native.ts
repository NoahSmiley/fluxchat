import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { isTauri } from "@/lib/tauri.js";
import { isPopout } from "@/lib/broadcast.js";

/**
 * The desktop app's native voice engine (crates/flux-voice through src-tauri/src/voice.rs). In
 * the desktop app, voice never touches the webview: the engine captures, processes (echo
 * cancellation, the noise model, gain control), publishes, receives, mixes and plays, and the
 * webview only drives it and shows its state. Screen share stays in the webview.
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

export type NativeVoiceEvent =
  | { type: "connection"; state: NativeConnectionState; error: string | null }
  | { type: "participants"; participants: NativeParticipant[] }
  | { type: "speaking"; identities: string[] }
  | { type: "stats"; stats: NativeStats }
  | { type: "devices"; devices: NativeDeviceList; status: NativeDeviceStatus }
  | { type: "model"; model: string; error: string | null; fallback: string | null };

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
  /** Subscribes to the engine's notifications; resolves to the unsubscribe function. */
  onEvent: (handler: (event: NativeVoiceEvent) => void): Promise<() => void> =>
    listen<NativeVoiceEvent>("voice-event", (e) => handler(e.payload)),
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
