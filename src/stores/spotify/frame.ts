import { convertFileSrc } from "@tauri-apps/api/core";
import { dbg } from "@/lib/debug.js";
import type { SpotifyPlayer, SpotifyPlayerEvent, SpotifyPlayerEvents, SpotifyPlayerState } from "./types.js";

/*
 * The window's side of the Spotify SDK's frame. The Web Playback SDK, the only third-party script
 * Flux runs, runs in a hidden frame on an origin of its own that the shell serves
 * (src-tauri/src/spotify.rs, src-tauri/spotify/player.js), so its code can't open this window's
 * storage, the DM keys among it, nor reach Tauri's IPC. This side makes the frame, sends it the
 * player's commands, answers its token requests with the Spotify access token (nothing else of
 * Flux's goes there) and turns its events back into the player's. What the frame sends is
 * untrusted: only messages from the frame's window and origin, of a known type and shape, are
 * taken. docs/ARCHITECTURE.md, "The Spotify SDK's frame".
 */

/** The scheme the shell serves the frame on (`SCHEME` in src-tauri/src/spotify.rs). */
const FRAME_SCHEME = "flux-spotify";
const FRAME_ID = "spotify-sdk-frame";
/** The SDK's connect answers once Spotify has; a frame that never says is taken as a no. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Token requests that come while a token is being fetched share it; past this many, they're dropped. */
const MAX_TOKEN_WAITERS = 8;
/** As player.js cuts them: names, messages and artwork addresses. */
const MAX_TEXT_LENGTH = 500;
const MAX_ITEMS = 16;
/** A week: longer than any track or episode. */
const MAX_MS = 7 * 24 * 3600_000;
/** Spotify's device ids are 40 hex digits; one goes into a Web API URL. */
const DEVICE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PLAYER_ERRORS = ["initialization_error", "authentication_error", "account_error", "playback_error"] as const;

type PlayerError = (typeof PLAYER_ERRORS)[number];
type Track = NonNullable<SpotifyPlayerState["track_window"]["current_track"]>;

/** What the window tells the frame, all it takes (player.js reads the same). */
type FrameCommand =
  | { type: "connect"; id: number; volume: number }
  | { type: "disconnect" | "pause" | "resume" }
  | { type: "seek"; positionMs: number }
  | { type: "volume"; volume: number }
  | { type: "token"; id: number; token: string };

/** What the window takes from the frame; anything else it sends is dropped. */
type FrameEvent =
  | { type: "sdk"; loaded: boolean }
  | { type: "token-request"; id: number }
  | { type: "connected"; id: number; connected: boolean }
  | { type: "ready" | "not-ready"; deviceId: string }
  | { type: "state"; state: SpotifyPlayerState | null }
  | { type: "error"; kind: PlayerError; message: string };

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isMs = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_MS;
const isText = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TEXT_LENGTH;

function isHttpsUrl(value: unknown): value is string {
  if (!isText(value)) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function readTrack(value: unknown): Track | undefined {
  if (!isRecord(value)) return undefined;
  const { uri, name, duration_ms, artists, album } = value;
  if (!isText(uri) || !isText(name) || !isMs(duration_ms) || !isRecord(album) || !isText(album.name)) return undefined;
  if (!Array.isArray(artists) || artists.length > MAX_ITEMS || !Array.isArray(album.images)) return undefined;
  const names: string[] = [];
  for (const artist of artists) {
    if (!isRecord(artist) || !isText(artist.name)) return undefined;
    names.push(artist.name);
  }
  // Artwork is only decoration: an image without an https address is left out, not the track.
  const urls = album.images.slice(0, MAX_ITEMS).flatMap((image) => (isRecord(image) && isHttpsUrl(image.url) ? [image.url] : []));
  return {
    uri,
    name,
    artists: names.map((artist) => ({ name: artist })),
    album: { name: album.name, images: urls.map((url) => ({ url })) },
    duration_ms,
  };
}

/** A player state (null: nothing loaded), or undefined if the value isn't one. */
function readState(value: unknown): SpotifyPlayerState | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.track_window)) return undefined;
  const { paused, position, duration } = value;
  const current = value.track_window.current_track;
  const track = current === null ? null : readTrack(current);
  if (typeof paused !== "boolean" || !isMs(position) || !isMs(duration) || track === undefined) return undefined;
  return { paused, position, duration, track_window: { current_track: track } };
}

/** The event in a message's data, rebuilt from the fields it may have; null for anything else. */
export function readFrameEvent(data: unknown): FrameEvent | null {
  if (!isRecord(data)) return null;
  switch (data.type) {
    case "sdk":
      return typeof data.loaded === "boolean" ? { type: "sdk", loaded: data.loaded } : null;
    case "token-request":
      return isId(data.id) ? { type: "token-request", id: data.id } : null;
    case "connected":
      return isId(data.id) && typeof data.connected === "boolean" ? { type: "connected", id: data.id, connected: data.connected } : null;
    case "ready":
    case "not-ready":
      return typeof data.deviceId === "string" && DEVICE_ID.test(data.deviceId) ? { type: data.type, deviceId: data.deviceId } : null;
    case "state": {
      const state = readState(data.state);
      return state === undefined ? null : { type: "state", state };
    }
    case "error":
      return PLAYER_ERRORS.includes(data.kind as PlayerError) && isText(data.message)
        ? { type: "error", kind: data.kind as PlayerError, message: data.message }
        : null;
    default:
      return null;
  }
}

/** The event in a message if it came from the frame's window, on the frame's origin; else null. */
export function readFrameMessage(message: MessageEvent, frameWindow: Window | null, frameOrigin: string): FrameEvent | null {
  if (!frameWindow || message.source !== frameWindow || message.origin !== frameOrigin) return null;
  return readFrameEvent(message.data);
}

/** The frame's page and its origin: flux-spotify://localhost, on Windows http://flux-spotify.localhost. */
export function frameAddress(): { url: string; origin: string } {
  const url = convertFileSrc("index.html", FRAME_SCHEME);
  // Not URL.origin, which is "null" for a scheme the URL standard doesn't know.
  return { url, origin: url.slice(0, url.indexOf("/", url.indexOf("//") + 2)) };
}

interface PlayerOptions {
  volume: number;
  /** The Spotify access token: the one thing of Flux's the frame is given. */
  getToken: () => Promise<string>;
}

interface Frame {
  element: HTMLIFrameElement;
  origin: string;
  /** The SDK's script has loaded in the frame. */
  loaded: boolean;
  onLoaded: (() => void) | null;
  /** Where the frame's events go: the newest player made. */
  player: FramePlayer | null;
  /** Token requests waiting on the token being fetched, or null while none is. */
  tokenWaiters: number[] | null;
}

declare global {
  interface Window {
    /** Kept across Vite HMR, like the player (types.ts), so the player and its frame stay together. */
    __fluxSpotifyFrame?: Frame;
  }
}

function send(frame: Frame, command: FrameCommand) {
  // Delivered only while the frame holds its own page: never to another origin.
  frame.element.contentWindow?.postMessage(command, frame.origin);
}

/** The SDK's player as the window drives it: each call a command to the frame. */
class FramePlayer implements SpotifyPlayer {
  /** Each event's callbacks, which take that event's data. */
  private listeners = new Map<SpotifyPlayerEvent, ((data: never) => void)[]>();
  private connects = new Map<number, (connected: boolean) => void>();
  private nextConnect = 0;

  constructor(private readonly frame: Frame, private readonly options: PlayerOptions) {}

  getToken() {
    return this.options.getToken();
  }

  connect() {
    const id = this.nextConnect++;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.settle(id, false), CONNECT_TIMEOUT_MS);
      this.connects.set(id, (connected) => {
        clearTimeout(timer);
        resolve(connected);
      });
      send(this.frame, { type: "connect", id, volume: this.options.volume });
    });
  }

  disconnect() {
    send(this.frame, { type: "disconnect" });
  }

  addListener<E extends SpotifyPlayerEvent>(event: E, callback: (data: SpotifyPlayerEvents[E]) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), callback]);
    return true;
  }

  removeListener(event: SpotifyPlayerEvent) {
    this.listeners.delete(event);
    return true;
  }

  setVolume(volume: number) {
    return this.command({ type: "volume", volume });
  }

  pause() {
    return this.command({ type: "pause" });
  }

  resume() {
    return this.command({ type: "resume" });
  }

  seek(positionMs: number) {
    return this.command({ type: "seek", positionMs });
  }

  receive(event: Exclude<FrameEvent, { type: "sdk" | "token-request" }>) {
    switch (event.type) {
      case "connected":
        return this.settle(event.id, event.connected);
      case "ready":
        return this.emit("ready", { device_id: event.deviceId });
      case "not-ready":
        return this.emit("not_ready", { device_id: event.deviceId });
      case "state":
        return this.emit("player_state_changed", event.state);
      case "error":
        return this.emit(event.kind, { message: event.message });
    }
  }

  private command(command: FrameCommand) {
    send(this.frame, command);
    return Promise.resolve();
  }

  private settle(id: number, connected: boolean) {
    const resolve = this.connects.get(id);
    this.connects.delete(id);
    resolve?.(connected);
  }

  private emit<E extends SpotifyPlayerEvent>(event: E, data: SpotifyPlayerEvents[E]) {
    for (const callback of this.listeners.get(event) ?? []) (callback as (data: SpotifyPlayerEvents[E]) => void)(data);
  }
}

function answerTokenRequest(frame: Frame, id: number) {
  const player = frame.player;
  if (!player) return;
  if (frame.tokenWaiters) {
    if (frame.tokenWaiters.length < MAX_TOKEN_WAITERS) frame.tokenWaiters.push(id);
    return;
  }
  const waiters = [id];
  frame.tokenWaiters = waiters;
  player.getToken()
    .then((token) => {
      for (const waiter of waiters) send(frame, { type: "token", id: waiter, token });
    })
    .catch((e) => dbg("spotify", "Fetching a Spotify token failed", e))
    .finally(() => {
      frame.tokenWaiters = null;
    });
}

function receive(frame: Frame, message: MessageEvent) {
  const event = readFrameMessage(message, frame.element.contentWindow, frame.origin);
  if (!event) return;
  if (event.type === "sdk") {
    if (!event.loaded) {
      dbg("spotify", "The SDK's script failed to load in its frame");
    } else if (!frame.loaded) {
      frame.loaded = true;
      const onLoaded = frame.onLoaded;
      frame.onLoaded = null;
      onLoaded?.();
    }
  } else if (event.type === "token-request") {
    answerTokenRequest(frame, event.id);
  } else {
    frame.player?.receive(event);
  }
}

/** Makes the SDK's frame, once; `onLoaded` runs when the SDK has loaded in it (at once if it has). */
export function loadSpotifyFrame(onLoaded: () => void) {
  const existing = window.__fluxSpotifyFrame;
  if (existing?.loaded) {
    onLoaded();
    return;
  }
  if (existing) {
    existing.onLoaded = onLoaded;
    return;
  }
  const { url, origin } = frameAddress();
  const element = document.createElement("iframe");
  element.id = FRAME_ID;
  element.title = "Spotify player";
  element.tabIndex = -1;
  element.setAttribute("aria-hidden", "true");
  // Scripts, on the frame's own origin, and nothing more: no popups, top navigation, forms or
  // dialogs. The SDK's player frame inside it inherits that, and the right to decrypt and play
  // audio from it.
  element.setAttribute("sandbox", "allow-scripts allow-same-origin");
  element.setAttribute("allow", "encrypted-media; autoplay");
  // Out of sight the way the SDK keeps its own player frame.
  for (const [property, value] of [["position", "absolute"], ["left", "-1px"], ["width", "0"], ["height", "0"], ["border", "none"]]) {
    element.style.setProperty(property, value, "important");
  }
  element.src = url;
  const frame: Frame = { element, origin, loaded: false, onLoaded, player: null, tokenWaiters: null };
  window.__fluxSpotifyFrame = frame;
  window.addEventListener("message", (message) => receive(frame, message));
  document.body.appendChild(element);
}

/** A player for the SDK in the frame; the frame's events go to the newest one made. */
export function createFramePlayer(options: PlayerOptions): SpotifyPlayer {
  const frame = window.__fluxSpotifyFrame;
  if (!frame) throw new Error("The Spotify SDK's frame isn't loaded");
  const player = new FramePlayer(frame, options);
  frame.player = player;
  return player;
}
