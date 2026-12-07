// The Spotify SDK's frame and its message protocol (docs/ARCHITECTURE.md, "The Spotify SDK's
// frame"): the window's side (src/stores/spotify/frame.ts) takes only known events from the
// frame's window on the frame's origin, and the frame's side (src-tauri/spotify/player.js) only
// known commands from the window that embeds it. Everything else is ignored.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("../../lib/debug.js", async () => (await import("./spotify-fakes.js")).debugModule());

import { convertFileSrc } from "@tauri-apps/api/core";
import { createFramePlayer, frameAddress, loadSpotifyFrame, readFrameEvent, readFrameMessage } from "@/stores/spotify/frame.js";
import { readCommand, SDK_URL, start, stateForWindow, type FrameWindow } from "../../../src-tauri/spotify/player.js";

const FRAME_ORIGIN = "flux-spotify://localhost";
const DEVICE = "0123456789abcdef0123456789abcdef01234567";
const track = {
  uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
  name: "Song",
  artists: [{ name: "Band" }, { name: "Guest" }],
  album: { name: "Album", images: [{ url: "https://i.scdn.co/image/ab67616d0000b273" }] },
  duration_ms: 200_000,
};
const state = { paused: false, position: 1000, duration: 200_000, track_window: { current_track: track } };

describe("messages from the Spotify SDK's frame", () => {
  const frameWindow = {} as Window;
  const ready = { type: "ready", deviceId: DEVICE };
  const message = (source: unknown, origin: string, data: unknown = ready) => ({ source, origin, data }) as MessageEvent;

  it("are taken only from the frame's window, on the frame's origin", () => {
    expect(readFrameMessage(message(frameWindow, FRAME_ORIGIN), frameWindow, FRAME_ORIGIN)).toEqual({ type: "ready", deviceId: DEVICE });
    // Another frame (a video player in chat), the window itself, or no source at all.
    expect(readFrameMessage(message({} as Window, FRAME_ORIGIN), frameWindow, FRAME_ORIGIN)).toBeNull();
    expect(readFrameMessage(message(window, "tauri://localhost"), frameWindow, FRAME_ORIGIN)).toBeNull();
    expect(readFrameMessage(message(null, FRAME_ORIGIN), frameWindow, FRAME_ORIGIN)).toBeNull();
    // The frame's window, holding a page from elsewhere: Spotify's own, or an opaque origin.
    for (const origin of ["https://sdk.scdn.co", "null", "http://flux-spotify.localhost.evil.example", ""]) {
      expect(readFrameMessage(message(frameWindow, origin), frameWindow, FRAME_ORIGIN)).toBeNull();
    }
    // No frame yet.
    expect(readFrameMessage(message(frameWindow, FRAME_ORIGIN), null, FRAME_ORIGIN)).toBeNull();
  });

  it("are ignored when their data has the wrong shape", () => {
    const at = (path: string[], value: unknown) => {
      const copy = structuredClone(state) as Record<string, unknown>;
      let target = copy;
      for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>;
      target[path[path.length - 1]] = value;
      return { type: "state", state: copy };
    };
    const bad: unknown[] = [
      null, undefined, "ready", 42, [], [{ type: "ready", deviceId: DEVICE }],
      {}, { type: "READY", deviceId: DEVICE }, { type: "eval", code: "1" }, { type: "invoke", cmd: "voice_join" },
      { type: "token", id: 1, token: "x" }, { type: "connect", id: 1, volume: 1 },
      { type: "sdk" }, { type: "sdk", loaded: "yes" },
      { type: "token-request" }, { type: "token-request", id: -1 }, { type: "token-request", id: 1.5 },
      { type: "token-request", id: "1" }, { type: "token-request", id: Number.NaN }, { type: "token-request", id: 2 ** 53 },
      { type: "connected", id: 1 }, { type: "connected", id: 1, connected: "true" },
      { type: "ready" }, { type: "ready", deviceId: "" }, { type: "ready", deviceId: "x".repeat(129) },
      { type: "ready", deviceId: "dev&device_id=other" }, { type: "ready", deviceId: "../me" }, { type: "not-ready", deviceId: 42 },
      { type: "state" }, { type: "state", state: "playing" }, { type: "state", state: [] },
      at(["paused"], "no"), at(["position"], -1), at(["position"], Number.NaN), at(["position"], Number.POSITIVE_INFINITY),
      at(["duration"], "200000"), at(["track_window"], null), at(["track_window", "current_track"], "spotify:track:x"),
      at(["track_window", "current_track", "name"], 42), at(["track_window", "current_track", "name"], "x".repeat(501)),
      at(["track_window", "current_track", "uri"], undefined), at(["track_window", "current_track", "artists"], "Band"),
      at(["track_window", "current_track", "artists"], [{ name: 1 }]), at(["track_window", "current_track", "artists"], Array(17).fill({ name: "a" })),
      at(["track_window", "current_track", "album"], "Album"), at(["track_window", "current_track", "album", "images"], "x"),
      at(["track_window", "current_track", "duration_ms"], -5),
      { type: "error", kind: "eval", message: "x" }, { type: "error", kind: "authentication_error", message: 42 },
      { type: "error", kind: "authentication_error", message: "x".repeat(501) },
    ];
    for (const data of bad) {
      expect([data, readFrameEvent(data)]).toEqual([data, null]);
      expect(readFrameMessage({ source: frameWindow, origin: FRAME_ORIGIN, data } as MessageEvent, frameWindow, FRAME_ORIGIN)).toBeNull();
    }
  });

  it("are rebuilt from the fields they may have, and nothing else", () => {
    expect(readFrameEvent({ type: "ready", deviceId: DEVICE, extra: "x" })).toEqual({ type: "ready", deviceId: DEVICE });
    const padded = {
      ...state,
      extra: { secret: true },
      track_window: { current_track: { ...track, album: { ...track.album, extra: 1 }, extra: 2 }, next_tracks: [track] },
    };
    expect(readFrameEvent({ type: "state", state: padded, extra: 3 })).toEqual({ type: "state", state });
    expect(readFrameEvent({ type: "state", state: null })).toEqual({ type: "state", state: null });
    const idle = { ...state, track_window: { current_track: null } };
    expect(readFrameEvent({ type: "state", state: idle })).toEqual({ type: "state", state: idle });
    expect(readFrameEvent({ type: "error", kind: "account_error", message: "Premium only" }))
      .toEqual({ type: "error", kind: "account_error", message: "Premium only" });
  });

  it("keep a track whose artwork isn't on https, without that artwork", () => {
    const images = [{ url: "javascript:alert(1)" }, { url: "http://i.scdn.co/a" }, { url: 7 }, "x", { url: "https://i.scdn.co/b" }];
    const event = readFrameEvent({ type: "state", state: { ...state, track_window: { current_track: { ...track, album: { name: "A", images } } } } });
    expect(event).toEqual({
      type: "state",
      state: { ...state, track_window: { current_track: { ...track, album: { name: "A", images: [{ url: "https://i.scdn.co/b" }] } } } },
    });
  });
});

describe("the window's side of the frame", () => {
  let frame: HTMLIFrameElement;
  let toFrame: MockInstance<(message: unknown, targetOrigin: string) => void>;
  const fromFrame = (data: unknown, origin = FRAME_ORIGIN, source: unknown = frame.contentWindow) =>
    window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));

  beforeEach(() => {
    document.body.replaceChildren();
    delete window.__fluxSpotifyFrame;
  });

  function load(onLoaded = vi.fn()) {
    loadSpotifyFrame(onLoaded);
    frame = document.getElementById("spotify-sdk-frame") as HTMLIFrameElement;
    toFrame = vi.spyOn(frame.contentWindow!, "postMessage") as unknown as typeof toFrame;
    return onLoaded;
  }

  it("is one hidden frame on the frame's own origin, sandboxed, that may play protected audio", () => {
    const first = load();
    const second = vi.fn();
    loadSpotifyFrame(second);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(frame.src).toBe(`${FRAME_ORIGIN}/index.html`);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(frame.getAttribute("allow")).toBe("encrypted-media; autoplay");
    expect(frame.getAttribute("aria-hidden")).toBe("true");

    // Ready only when the SDK says so from the frame: the newest caller hears it, once.
    fromFrame({ type: "sdk", loaded: true }, "https://sdk.scdn.co");
    fromFrame({ type: "sdk", loaded: true }, FRAME_ORIGIN, window);
    expect(second).not.toHaveBeenCalled();
    fromFrame({ type: "sdk", loaded: true });
    fromFrame({ type: "sdk", loaded: true });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    const third = vi.fn();
    loadSpotifyFrame(third);
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("is addressed as Tauri forms the scheme's address on each platform", () => {
    expect(frameAddress()).toEqual({ url: `${FRAME_ORIGIN}/index.html`, origin: FRAME_ORIGIN });
    vi.mocked(convertFileSrc).mockReturnValueOnce("http://flux-spotify.localhost/index.html");
    expect(frameAddress()).toEqual({ url: "http://flux-spotify.localhost/index.html", origin: "http://flux-spotify.localhost" });
  });

  describe("with a player", () => {
    let getToken: ReturnType<typeof vi.fn<() => Promise<string>>>;
    let player: ReturnType<typeof createFramePlayer>;

    beforeEach(() => {
      load();
      fromFrame({ type: "sdk", loaded: true });
      getToken = vi.fn(() => Promise.resolve("spotify-access-token"));
      player = createFramePlayer({ volume: 0.5, getToken });
    });

    afterEach(() => vi.useRealTimers());

    it("answers a token request with the Spotify access token alone, to the frame's origin only", async () => {
      fromFrame({ type: "token-request", id: 7 });
      await vi.waitFor(() => expect(toFrame).toHaveBeenCalledWith({ type: "token", id: 7, token: "spotify-access-token" }, FRAME_ORIGIN));
      expect(toFrame).toHaveBeenCalledTimes(1);
      expect(Object.keys(toFrame.mock.calls[0][0] as object)).toEqual(["type", "id", "token"]);
    });

    it("asks nothing for token requests from anywhere else", async () => {
      fromFrame({ type: "token-request", id: 1 }, "https://sdk.scdn.co");
      fromFrame({ type: "token-request", id: 2 }, FRAME_ORIGIN, window);
      fromFrame({ type: "token-request", id: -3 });
      await Promise.resolve();
      expect(getToken).not.toHaveBeenCalled();
      expect(toFrame).not.toHaveBeenCalled();
    });

    it("fetches one token for requests that come while it is fetching, and stops queueing at eight", async () => {
      let resolve: (token: string) => void = () => {};
      getToken.mockImplementation(() => new Promise((r) => (resolve = r)));
      for (let id = 0; id < 12; id++) fromFrame({ type: "token-request", id });
      expect(getToken).toHaveBeenCalledTimes(1);
      resolve("spotify-access-token");
      await vi.waitFor(() => expect(toFrame).toHaveBeenCalledTimes(8));
      expect(toFrame.mock.calls.map(([command]) => (command as { id: number }).id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      // Once answered, the next request fetches again.
      getToken.mockImplementation(() => Promise.resolve("next-token"));
      fromFrame({ type: "token-request", id: 20 });
      await vi.waitFor(() => expect(toFrame).toHaveBeenLastCalledWith({ type: "token", id: 20, token: "next-token" }, FRAME_ORIGIN));
    });

    it("turns the frame's events into the player's", () => {
      const ready = vi.fn();
      const notReady = vi.fn();
      const changed = vi.fn();
      const failed = vi.fn();
      player.addListener("ready", ready);
      player.addListener("not_ready", notReady);
      player.addListener("player_state_changed", changed);
      player.addListener("authentication_error", failed);
      fromFrame({ type: "ready", deviceId: DEVICE });
      fromFrame({ type: "not-ready", deviceId: DEVICE });
      fromFrame({ type: "state", state });
      fromFrame({ type: "error", kind: "authentication_error", message: "Authentication failed" });
      // The same from elsewhere, or malformed: nothing.
      fromFrame({ type: "ready", deviceId: "other" }, "https://sdk.scdn.co");
      fromFrame({ type: "state", state: { ...state, paused: "no" } });
      expect(ready.mock.calls).toEqual([[{ device_id: DEVICE }]]);
      expect(notReady.mock.calls).toEqual([[{ device_id: DEVICE }]]);
      expect(changed.mock.calls).toEqual([[state]]);
      expect(failed.mock.calls).toEqual([[{ message: "Authentication failed" }]]);

      player.removeListener("ready");
      fromFrame({ type: "ready", deviceId: DEVICE });
      expect(ready).toHaveBeenCalledTimes(1);
    });

    it("sends the player's commands to the frame's origin only", async () => {
      const connected = player.connect();
      expect(toFrame).toHaveBeenLastCalledWith({ type: "connect", id: 0, volume: 0.5 }, FRAME_ORIGIN);
      fromFrame({ type: "connected", id: 0, connected: true }, "https://sdk.scdn.co");
      fromFrame({ type: "connected", id: 0, connected: true });
      await expect(connected).resolves.toBe(true);

      await player.pause();
      await player.resume();
      await player.seek(61_000);
      await player.setVolume(0.25);
      player.disconnect();
      expect(toFrame.mock.calls.slice(1)).toEqual([
        [{ type: "pause" }, FRAME_ORIGIN],
        [{ type: "resume" }, FRAME_ORIGIN],
        [{ type: "seek", positionMs: 61_000 }, FRAME_ORIGIN],
        [{ type: "volume", volume: 0.25 }, FRAME_ORIGIN],
        [{ type: "disconnect" }, FRAME_ORIGIN],
      ]);
    });

    it("takes a frame that never answers a connect as a no", async () => {
      vi.useFakeTimers();
      const connected = player.connect();
      vi.advanceTimersByTime(30_000);
      await expect(connected).resolves.toBe(false);
      // A late answer changes nothing.
      fromFrame({ type: "connected", id: 0, connected: true });
    });
  });
});

describe("the frame's side", () => {
  class SdkPlayer {
    static made: SdkPlayer[] = [];
    listeners = new Map<string, (data: unknown) => void>();
    connect = vi.fn(async () => true);
    disconnect = vi.fn();
    pause = vi.fn(async () => {});
    resume = vi.fn(async () => {});
    seek = vi.fn(async (_ms: number) => {});
    setVolume = vi.fn(async (_volume: number) => {});
    constructor(readonly options: { name: string; volume: number; getOAuthToken: (callback: (token: string) => void) => void }) {
      SdkPlayer.made.push(this);
    }
    addListener(event: string, callback: (data: unknown) => void) {
      this.listeners.set(event, callback);
      return true;
    }
    emit(event: string, data: unknown) {
      this.listeners.get(event)?.(data);
    }
  }

  function frameWindow() {
    SdkPlayer.made = [];
    const parent = { postMessage: vi.fn() };
    let listener: (event: { source: unknown; data: unknown }) => void = () => {};
    const script = { src: "", onerror: null as (() => void) | null };
    const win: FrameWindow = {
      parent,
      addEventListener: (_type, callback) => (listener = callback),
      document: { createElement: () => script, head: { append: vi.fn() } },
      Spotify: { Player: SdkPlayer },
    };
    start(win);
    const command = (data: unknown, source: unknown = parent) => listener({ source, data });
    const sent = () => parent.postMessage.mock.calls.map(([event]) => event);
    return { win, parent, script, command, sent };
  }

  it("takes only known commands of the right shape", () => {
    expect(readCommand({ type: "connect", id: 1, volume: 0.5 })).toEqual({ type: "connect", id: 1, volume: 0.5 });
    expect(readCommand({ type: "seek", positionMs: 1500.4, extra: 1 })).toEqual({ type: "seek", positionMs: 1500 });
    expect(readCommand({ type: "token", id: 3, token: "t" })).toEqual({ type: "token", id: 3, token: "t" });
    for (const data of [
      null, "pause", [], {}, { type: "eval" }, { type: "connect", id: 1 }, { type: "connect", id: -1, volume: 0.5 },
      { type: "connect", id: 1, volume: 1.5 }, { type: "connect", id: 1, volume: Number.NaN }, { type: "connect", id: 1, volume: "0.5" },
      { type: "seek", positionMs: -1 }, { type: "seek", positionMs: "1" }, { type: "seek", positionMs: Number.POSITIVE_INFINITY },
      { type: "volume", volume: -0.1 }, { type: "token", id: 1, token: "" }, { type: "token", id: 1, token: "x".repeat(4097) },
      { type: "token", id: "1", token: "t" }, { type: "token", id: 1, token: 42 },
    ]) {
      expect([data, readCommand(data)]).toEqual([data, null]);
    }
  });

  it("loads the SDK and says whether it did", () => {
    const { win, script, sent } = frameWindow();
    expect(script.src).toBe(SDK_URL);
    expect(SDK_URL).toBe("https://sdk.scdn.co/spotify-player.js");
    win.onSpotifyWebPlaybackSDKReady!();
    script.onerror!();
    expect(sent()).toEqual([{ type: "sdk", loaded: true }, { type: "sdk", loaded: false }]);
  });

  it("takes commands only from the window that embeds it", () => {
    const { command } = frameWindow();
    command({ type: "connect", id: 1, volume: 0.5 }, {});
    command({ type: "connect", id: 1, volume: 0.5 }, null);
    command({ type: "connect", id: 1, volume: 2 });
    expect(SdkPlayer.made).toHaveLength(0);
    command({ type: "connect", id: 1, volume: 0.5 });
    expect(SdkPlayer.made).toHaveLength(1);
    expect(SdkPlayer.made[0].options).toMatchObject({ name: "Flux", volume: 0.5 });
  });

  it("makes the SDK's player once and connects it on each connect", async () => {
    const { command, sent } = frameWindow();
    command({ type: "connect", id: 1, volume: 0.5 });
    command({ type: "connect", id: 2, volume: 0.9 });
    const [player] = SdkPlayer.made;
    expect(SdkPlayer.made).toHaveLength(1);
    expect(player.connect).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(sent()).toEqual([{ type: "connected", id: 1, connected: true }, { type: "connected", id: 2, connected: true }]));

    command({ type: "pause" });
    command({ type: "resume" });
    command({ type: "seek", positionMs: 4000 });
    command({ type: "volume", volume: 0.2 });
    command({ type: "disconnect" });
    command({ type: "seek", positionMs: 4000 }, {});
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(player.resume).toHaveBeenCalledTimes(1);
    expect(player.seek.mock.calls).toEqual([[4000]]);
    expect(player.setVolume.mock.calls).toEqual([[0.2]]);
    expect(player.disconnect).toHaveBeenCalledTimes(1);
  });

  it("asks the window for the token and gives the SDK what the window answers", () => {
    const { command, sent } = frameWindow();
    command({ type: "connect", id: 1, volume: 0.5 });
    const callback = vi.fn();
    SdkPlayer.made[0].options.getOAuthToken(callback);
    expect(sent()).toContainEqual({ type: "token-request", id: 0 });
    command({ type: "token", id: 0, token: "from-elsewhere" }, {});
    command({ type: "token", id: 9, token: "unasked" });
    expect(callback).not.toHaveBeenCalled();
    command({ type: "token", id: 0, token: "spotify-access-token" });
    command({ type: "token", id: 0, token: "again" });
    expect(callback.mock.calls).toEqual([["spotify-access-token"]]);
  });

  it("sends the SDK's events with only the fields the window uses, and the window takes them", () => {
    const { command, sent } = frameWindow();
    command({ type: "connect", id: 1, volume: 0.5 });
    const player = SdkPlayer.made[0];
    const sdkState = {
      ...state,
      context: { uri: "spotify:playlist:x", metadata: { private: true } },
      disallows: { pausing: false },
      track_window: { current_track: { ...track, id: "4uLU", media_type: "audio", album: { ...track.album, uri: "spotify:album:y" } }, previous_tracks: [track], next_tracks: [track] },
    };
    player.emit("player_state_changed", sdkState);
    player.emit("player_state_changed", null);
    player.emit("ready", { device_id: DEVICE });
    player.emit("authentication_error", { message: "Invalid token scopes." });
    const events = sent().filter((event) => (event as { type: string }).type !== "connected");
    expect(events).toEqual([
      { type: "state", state },
      { type: "state", state: null },
      { type: "ready", deviceId: DEVICE },
      { type: "error", kind: "authentication_error", message: "Invalid token scopes." },
    ]);
    for (const event of events) expect(readFrameEvent(event)).toEqual(event);
    expect(stateForWindow("garbage")).toBeNull();
  });
});
