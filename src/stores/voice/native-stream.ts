/**
 * The desktop app's native stream in a call (docs/STREAMING.md): the Go Live picker's state,
 * starting and stopping the stream, keeping its codec right as viewers come and go, and what the
 * engine says about it (state, fallbacks, stats, its frame encryption).
 *
 * The stream publishes as `<userId>-stream` in the call's screen room, with the member's own
 * `screen` key (CallKeys installs and switches it). The session owns the stream's lifetime:
 * leaving the call, switching rooms, reloading the webview and quitting the app all stop it.
 */
import { create } from "zustand";
import { RoomEvent, type Room } from "livekit-client";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { CODEC_PREFERENCE, chooseStreamCodec, codecName, viewerDecoders } from "./codec-choice.js";
import { loadGoLiveChoice, presetFor, resolveChoice, saveGoLiveChoice, sharingLabel, streamSize, type GoLiveChoice } from "./go-live.js";
import {
  nativeStream,
  type NativeEncryptionState, type NativeStreamCaps, type NativeStreamCodec, type NativeStreamEvent,
  type NativeStreamState, type NativeStreamStats, type NativeStreamTarget,
} from "./native.js";
import { SHARING_ATTRIBUTE } from "./participants.js";
import { noteStreamSample } from "./stream-diagnostics.js";
import { streamIdentity } from "./stream-identity.js";
import { formatTarget, TARGET_ATTRIBUTE, type StreamTarget } from "./stream-report.js";
import type { VoiceStore } from "./types.js";
import { streamCopies } from "./watching.js";

/** What a stream needs from the call it belongs to. */
export interface StreamContext {
  channelId: string;
  selfId: string;
  /** The webview's screen room: who watches, and what each of them decodes. */
  screenRoom: Room | null;
  /** Installs our latest own `screen` key into the stream and sends with it. */
  syncKey: () => Promise<void>;
  /** False once the call the stream started in has ended. */
  isCurrent: () => boolean;
}

export interface StreamNotice {
  tone: "info" | "error";
  text: string;
}

export interface GoLiveState {
  pickerOpen: boolean;
  /** The picker's current choices (remembered once a stream starts). */
  choice: GoLiveChoice;
  /** What can be streamed; null while it is being listed. */
  targets: NativeStreamTarget[] | null;
  targetsError: string | null;
  /** Screen Recording permission is off (macOS). */
  permissionDenied: boolean;
  /** Target id to a data URL. */
  thumbnails: Record<string, string>;
  /** The hardware encoders, measured; null until they are. */
  caps: NativeStreamCaps[] | null;
  starting: boolean;
  /** Why the last Go Live failed, shown in the picker. */
  startError: string | null;
  /** What we stream, once live. */
  live: { target: NativeStreamTarget } | null;
  /** The engine's state for the running stream. */
  engineState: NativeStreamState | null;
  stats: NativeStreamStats | null;
  /** The codec streamed now. */
  codec: NativeStreamCodec | null;
  /** Our stream's frame encryption (`missingKey`: nothing goes out until the key is in). */
  encryption: NativeEncryptionState | null;
  /** A fallback while live, or why the stream ended. */
  notice: StreamNotice | null;

  openPicker: () => void;
  closePicker: () => void;
  setChoice: (choice: GoLiveChoice) => void;
  refreshTargets: () => Promise<void>;
  refreshThumbnails: (ids: string[]) => Promise<void>;
  goLive: () => Promise<void>;
  stop: () => Promise<void>;
  dismissNotice: () => void;
  openPermissionSettings: () => void;
  /** A current picture of what we stream, for our own tile (the webview doesn't watch it). */
  preview: (targetId: string, maxSize: number) => Promise<string | null>;
}

/** How long viewer changes settle before the codec is checked (a joiner's decoders arrive just after them). */
const CODEC_SETTLE_MS = 800;
/**
 * The least a copy of the stream is held to, whatever the upload budget and the number of copies:
 * below about this even its smallest size at 60 fps looks worse than a pause would.
 */
const MIN_UPLOAD_CAP_KBPS = 2_000;

/**
 * The upload each copy of our stream may use (docs/STREAMING.md, "Upload"): the server's budget for
 * streams over the copies the server sends, one to each member who watches it (and one to every
 * older client, which takes every stream; native stream publishers take nothing: `streamCopies`).
 * The publisher's own estimate can't see this: its path to the server is the LAN, while each
 * remote copy goes out through the home's upload. 0: no limit.
 */
export function uploadCapKbps(budgetKbps: number | undefined, copies: number): number {
  if (!budgetKbps || budgetKbps <= 0) return 0;
  return Math.max(MIN_UPLOAD_CAP_KBPS, Math.floor(budgetKbps / Math.max(1, copies)));
}
/** Picker thumbnails fit in this many pixels square. */
const THUMBNAIL_SIZE = 480;

/** The engine's error text, without the "stream: " its errors carry. */
function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "Something went wrong";
  return text.replace(/^stream:\s*/i, "");
}

function isPermissionError(e: unknown): boolean {
  return /permission/i.test(errorText(e));
}

/** An engine message as people read it: codec names ("H.264"), and no target ids. */
function plain(text: string): string {
  if (/^(display|window|app):\S+ is gone$/i.test(text)) return "what you shared closed or disconnected";
  return text.replace(/\b(av1|hevc|h264)\b/gi, (m) => codecName(m));
}

/** `plain`, as a sentence of its own ("Streaming in H.264 (HEVC was not available)"). */
function readable(text: string): string {
  const sentence = plain(text);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** One stream's run: its call, its codec, and the viewers it follows. */
class StreamRun {
  codec: NativeStreamCodec | null = null;
  encodable: NativeStreamCodec[] = [];
  private unwatch: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private switching = false;
  /** The codec last asked for, so a codec the engine won't take isn't asked for again and again. */
  private asked: NativeStreamCodec | null = null;
  /** The server's upload budget for streams (kbps), and the cap per copy the engine has. */
  uploadKbps: number | undefined;
  uploadCap = 0;
  disposed = false;

  constructor(readonly ctx: StreamContext) {}

  /** The upload each copy may use, for who watches now. */
  wantedUploadCap(): number {
    const room = this.ctx.screenRoom;
    return uploadCapKbps(this.uploadKbps, room ? streamCopies(room.remoteParticipants.values(), this.ctx.selfId) : 0);
  }

  /** The codec the current viewers call for. */
  wanted(): NativeStreamCodec {
    const room = this.ctx.screenRoom;
    return chooseStreamCodec(this.encodable, room ? viewerDecoders(room.remoteParticipants.values()) : []);
  }

  /** Follows viewers joining, leaving, watching and saying what they decode. */
  watch() {
    const room = this.ctx.screenRoom;
    if (!room) return;
    const changed = () => this.schedule();
    const events = [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.ParticipantAttributesChanged];
    for (const event of events) room.on(event, changed);
    this.unwatch = () => events.forEach((event) => room.off(event, changed));
    // Someone may have joined while the stream was starting.
    this.schedule();
  }

  schedule() {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.recheckUpload();
      void this.recheck();
    }, CODEC_SETTLE_MS);
  }

  /** Shares the upload out again as copies come and go. */
  async recheckUpload() {
    const cap = this.wantedUploadCap();
    if (this.disposed || cap === this.uploadCap) return;
    this.uploadCap = cap;
    try {
      await nativeStream.setUploadCap(cap);
      dbg("voice", `Stream held to ${cap} kbps a copy`);
    } catch (e) {
      dbg("voice", "Capping the stream's upload failed", e);
    }
  }

  /** Moves the stream to the codec the viewers call for (docs/STREAMING.md, "Codec choice"). */
  async recheck() {
    if (this.disposed || this.switching || this.codec === null) return;
    const want = this.wanted();
    if (want === this.codec || want === this.asked) return;
    this.switching = true;
    this.asked = want;
    try {
      const now = await nativeStream.setCodec(want);
      if (this.disposed) return;
      this.codec = now;
      useGoLiveStore.setState({ codec: now });
      dbg("voice", `Stream moved to ${now} for its viewers (asked for ${want})`);
    } catch (e) {
      dbg("voice", `Moving the stream to ${want} failed`, e);
    } finally {
      this.switching = false;
    }
    // Viewers may have changed again meanwhile.
    if (!this.disposed && this.wanted() !== this.codec) this.schedule();
  }

  /** The engine streams `codec` now (its stats say so). */
  observed(codec: NativeStreamCodec) {
    if (codec === this.codec) return;
    this.codec = codec;
    if (codec === this.asked) this.asked = null;
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.unwatch?.();
  }
}

let current: StreamRun | null = null;
let voiceStore: VoiceStore | null = null;
let provideContext: (() => StreamContext | null) | null = null;

async function refreshTargets(): Promise<void> {
  const set = useGoLiveStore.setState;
  try {
    const targets = await nativeStream.listTargets();
    const { caps, choice } = useGoLiveStore.getState();
    set({ targets, targetsError: null, permissionDenied: false, choice: resolveChoice(choice, targets, caps) });
  } catch (e) {
    dbg("voice", "Listing what can be streamed failed", e);
    set({ targets: [], targetsError: errorText(e), permissionDenied: isPermissionError(e) });
    return;
  }
  // The app measures the encoders once for this computer (about a second the first time, then
  // kept) and again only when a larger display has been plugged in, so asking each time the
  // picker opens costs nothing. The choices narrow when they are in.
  try {
    const caps = await nativeStream.caps();
    const { targets, choice, caps: had } = useGoLiveStore.getState();
    if (had && JSON.stringify(had) === JSON.stringify(caps)) return;
    set({ caps, choice: resolveChoice(choice, targets ?? [], caps) });
  } catch (e) {
    dbg("voice", "Measuring the hardware encoders failed", e);
  }
}

async function refreshThumbnails(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const shots = await nativeStream.thumbnails(ids, THUMBNAIL_SIZE);
    if (shots.length === 0) return;
    useGoLiveStore.setState((s) => ({
      thumbnails: { ...s.thumbnails, ...Object.fromEntries(shots.map((t) => [t.id, t.dataUrl])) },
    }));
  } catch (e) {
    if (isPermissionError(e)) useGoLiveStore.setState({ permissionDenied: true });
    else dbg("voice", "Target pictures failed", e);
  }
}

async function goLive(): Promise<void> {
  const set = useGoLiveStore.setState;
  const state = useGoLiveStore.getState();
  if (state.starting || state.live) return;
  const ctx = provideContext?.() ?? null;
  if (!ctx) {
    set({ startError: "Join a call to go live." });
    return;
  }
  const { choice } = state;
  const target = state.targets?.find((t) => t.id === choice.targetId);
  if (!target) {
    set({ startError: "Pick something to stream." });
    return;
  }
  saveGoLiveChoice(choice);
  const run = new StreamRun(ctx);
  current = run;
  set({ starting: true, startError: null, notice: null, stats: null, encryption: null });
  try {
    const tokens = await api.getVoiceToken(ctx.channelId, { stream: true });
    if (!tokens.streamToken || !tokens.screenUrl) throw new Error("This server can't take a stream from the desktop app yet.");
    const caps = useGoLiveStore.getState().caps ?? await nativeStream.caps();
    set({ caps });
    run.encodable = caps.map((c) => c.codec);
    run.uploadKbps = tokens.streamUploadKbps;
    run.uploadCap = run.wantedUploadCap();
    // Our key first: frames the stream sends before it has one are dropped, never sent in the clear.
    await ctx.syncKey();
    if (current !== run) return;
    const info = await nativeStream.start({
      url: tokens.screenUrl,
      token: tokens.streamToken,
      // Only as our own stream: the engine refuses any other identity, now and on reconnects.
      expectedIdentity: streamIdentity(ctx.selfId),
      targetId: target.id,
      preset: presetFor(choice.resolution, choice.fps),
      mode: choice.mode,
      codec: run.wanted(),
      audio: choice.audio,
      cursor: true,
      ...(run.uploadCap > 0 && { uploadCapKbps: run.uploadCap }),
    });
    if (current !== run || !ctx.isCurrent()) {
      // Stopped, or the call ended, while it started.
      if (current === run) current = null;
      run.dispose();
      await nativeStream.stop();
      set({ starting: false });
      return;
    }
    run.codec = info.codec;
    run.watch();
    set({ starting: false, pickerOpen: false, live: { target }, codec: info.codec });
    voiceStore?.setState({ isScreenSharing: true });
    // What we share, for the cards of those who haven't chosen to watch (no window titles).
    const size = streamSize(target, choice.resolution);
    const fps = choice.resolution === "source" ? Math.min(target.refreshHz || 60, 144) : Math.min(choice.fps, target.refreshHz || choice.fps);
    tellSharing(ctx.screenRoom, sharingLabel(target), { width: size.width, height: size.height, fps });
  } catch (e) {
    dbg("voice", "Going live failed", e);
    if (current === run) current = null;
    run.dispose();
    set({ starting: false, startError: readable(errorText(e)), ...(isPermissionError(e) && { permissionDenied: true }) });
  }
}

/**
 * Tells the screen room what we share and what the stream is asked to be, its target (both "" when
 * we stop: the attributes go). Viewers show the target beside what they measure.
 */
function tellSharing(room: Room | null, label: string, target: StreamTarget | null = null) {
  room?.localParticipant.setAttributes({ [SHARING_ATTRIBUTE]: label, [TARGET_ATTRIBUTE]: target ? formatTarget(target) : "" })
    .catch((e: unknown) => dbg("voice", "Telling the room what we share failed", e));
}

/** One second of our stream, for "Copy diagnostics". */
function streamingSample(s: NativeStreamStats): Record<string, number | string> {
  return {
    captureFps: s.captureFps, encodedFps: s.encodedFps, sentFps: s.sentFps, targetFps: s.targetFps,
    size: `${s.width}x${s.height}`, captureSize: `${s.captureWidth}x${s.captureHeight}`,
    sentKbps: s.sentKbps, encodedKbps: s.bitrateKbps, targetKbps: s.targetKbps, encodeMs: s.encodeMs, encodeMaxMs: s.encodeMaxMs,
    heldBy: s.heldBy || "nothing", limitation: s.qualityLimitation, keyframes: s.keyframes,
    lost: s.droppedQueue + s.droppedEncoder + s.droppedSend + s.droppedWebrtc, rttMs: s.rttMs, lossPercent: s.fractionLost * 100,
    lowLayer: s.lowWidth ? `${s.lowWidth}x${s.lowHeight}` : "none", lowFps: s.lowWidth ? s.lowFps : -1, lowKbps: s.lowWidth ? s.lowKbps : -1,
  };
}

/** Stops the native stream (the stop button, leaving the call, switching rooms). */
export async function stopNativeStream(notice?: StreamNotice): Promise<void> {
  const run = current;
  current = null;
  run?.dispose();
  if (run && useGoLiveStore.getState().live && run.ctx.isCurrent()) tellSharing(run.ctx.screenRoom, "");
  const { live, starting } = useGoLiveStore.getState();
  useGoLiveStore.setState({
    live: null, starting: false, engineState: null, stats: null, codec: null, encryption: null,
    ...(notice && { notice }),
  });
  if (live) voiceStore?.setState({ isScreenSharing: false });
  if (run || live || starting) await nativeStream.stop().catch((e) => dbg("voice", "Stopping the stream failed", e));
}

function onEngineEvent(event: NativeStreamEvent) {
  const set = useGoLiveStore.setState;
  switch (event.type) {
    case "streamState": {
      const { live } = useGoLiveStore.getState();
      if (event.state === "stopped") {
        // Ended by the engine (the window closed, capture failed, the connection dropped). A
        // failed start is reported where it was started.
        if (live && current) {
          void stopNativeStream({
            tone: event.error ? "error" : "info",
            text: event.error ? `Your stream stopped: ${plain(errorText(event.error))}.` : "Your stream ended.",
          });
        }
        return;
      }
      set({ engineState: event.state, ...(event.error && { notice: { tone: "info", text: readable(errorText(event.error)) } }) });
      return;
    }
    case "streamStats": {
      if (!current) return;
      const codec = CODEC_PREFERENCE.find((c) => c === event.stats.codec);
      if (codec) current.observed(codec);
      set({ stats: event.stats, ...(codec && { codec }) });
      noteStreamSample("streaming", streamingSample(event.stats));
      return;
    }
    case "streamEncryption":
      if (current) set({ encryption: event.state });
      return;
  }
}

export const useGoLiveStore = create<GoLiveState>()((set, get) => ({
  pickerOpen: false,
  choice: loadGoLiveChoice(),
  targets: null,
  targetsError: null,
  permissionDenied: false,
  thumbnails: {},
  caps: null,
  starting: false,
  startError: null,
  live: null,
  engineState: null,
  stats: null,
  codec: null,
  encryption: null,
  notice: null,

  openPicker: () => {
    set({ pickerOpen: true, startError: null, targets: get().targets ?? null });
    void get().refreshTargets();
  },
  closePicker: () => set({ pickerOpen: false }),
  setChoice: (choice) => {
    const { targets, caps } = get();
    set({ choice: targets ? resolveChoice(choice, targets, caps) : choice, startError: null });
  },
  refreshTargets,
  refreshThumbnails,
  goLive,
  stop: () => stopNativeStream(),
  dismissNotice: () => set({ notice: null }),
  openPermissionSettings: () => {
    nativeStream.openPermissionSettings().catch((e) => dbg("voice", "Opening System Settings failed", e));
  },
  preview: (targetId, maxSize) => nativeStream.thumbnails([targetId], maxSize)
    .then((shots) => shots[0]?.dataUrl ?? null)
    .catch(() => null),
}));

/**
 * In the desktop app's main window: follows the engine's stream events, and stops a stream that
 * outlived the page that started it (a reload) or that the page is leaving.
 */
export function initNativeStream(voice: VoiceStore, context: () => StreamContext | null) {
  voiceStore = voice;
  provideContext = context;
  nativeStream.onEvent(onEngineEvent).catch((e) => dbg("voice", "Stream events unavailable", e));
  nativeStream.stop().catch(() => {});
  window.addEventListener("beforeunload", () => {
    if (current || useGoLiveStore.getState().live) void nativeStream.stop();
  });
}
