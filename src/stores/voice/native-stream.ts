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
import { chooseStreamCodec, codecName, viewerDecoders } from "./codec-choice.js";
import { loadGoLiveChoice, presetFor, resolveChoice, saveGoLiveChoice, type GoLiveChoice } from "./go-live.js";
import {
  nativeStream,
  type NativeEncryptionState, type NativeStreamCaps, type NativeStreamCodec, type NativeStreamEvent,
  type NativeStreamInfo, type NativeStreamState, type NativeStreamStats, type NativeStreamTarget,
} from "./native.js";
import type { VoiceStore } from "./types.js";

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

interface LiveStream {
  target: NativeStreamTarget;
  choice: GoLiveChoice;
  info: NativeStreamInfo;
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
  live: LiveStream | null;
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
  disposed = false;

  constructor(readonly ctx: StreamContext) {}

  /** The codec the current viewers call for. */
  wanted(): NativeStreamCodec {
    const room = this.ctx.screenRoom;
    return chooseStreamCodec(this.encodable, room ? viewerDecoders(room.remoteParticipants.values()) : []);
  }

  /** Follows viewers joining, leaving and saying what they decode. */
  watch() {
    const room = this.ctx.screenRoom;
    if (!room) return;
    const changed = () => this.schedule();
    room
      .on(RoomEvent.ParticipantConnected, changed)
      .on(RoomEvent.ParticipantDisconnected, changed)
      .on(RoomEvent.ParticipantAttributesChanged, changed);
    this.unwatch = () => {
      room
        .off(RoomEvent.ParticipantConnected, changed)
        .off(RoomEvent.ParticipantDisconnected, changed)
        .off(RoomEvent.ParticipantAttributesChanged, changed);
    };
    // Someone may have joined while the stream was starting.
    this.schedule();
  }

  schedule() {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.recheck();
    }, CODEC_SETTLE_MS);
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

function asCodec(name: string | undefined): NativeStreamCodec | null {
  return name === "av1" || name === "hevc" || name === "h264" ? name : null;
}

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
  if (useGoLiveStore.getState().caps) return;
  // The encoders are measured once (about a second); the choices narrow when they are in.
  try {
    const caps = await nativeStream.caps();
    const { targets, choice } = useGoLiveStore.getState();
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
    // Our key first: frames the stream sends before it has one are dropped, never sent in the clear.
    await ctx.syncKey();
    if (current !== run) return;
    const info = await nativeStream.start({
      url: tokens.screenUrl,
      token: tokens.streamToken,
      targetId: target.id,
      preset: presetFor(choice.resolution, choice.fps),
      mode: choice.mode,
      codec: run.wanted(),
      audio: choice.audio,
      cursor: true,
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
    set({ starting: false, pickerOpen: false, live: { target, choice, info }, codec: info.codec });
    voiceStore?.setState({ isScreenSharing: true });
  } catch (e) {
    dbg("voice", "Going live failed", e);
    if (current === run) current = null;
    run.dispose();
    set({ starting: false, startError: readable(errorText(e)), ...(isPermissionError(e) && { permissionDenied: true }) });
  }
}

/** Stops the native stream (the stop button, leaving the call, switching rooms). */
export async function stopNativeStream(notice?: StreamNotice): Promise<void> {
  const run = current;
  current = null;
  run?.dispose();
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
      const codec = asCodec(event.stats.codec);
      if (codec) current.observed(codec);
      set({ stats: event.stats, ...(codec && { codec }) });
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
