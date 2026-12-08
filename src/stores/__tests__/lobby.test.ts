import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { installMediaFakes } from "./voice-fakes.js";

vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { lobbyMusic, stopLobbyMusic, updateLobbyMusic } from "@/stores/voice/lobby.js";

/** Cache Storage, in memory. */
function fakeCaches() {
  const kept = new Map<string, Response>();
  return {
    kept,
    open: async () => ({
      match: async (url: string) => kept.get(url)?.clone(),
      put: async (url: string, res: Response) => void kept.set(url, res),
    }),
  };
}

const initial = useVoiceStore.getState();
let fetches: string[];
let release: () => void;

beforeEach(() => {
  installMediaFakes();
  fetches = [];
  let gate = Promise.resolve();
  release = () => {};
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetches.push(url);
    await gate;
    // Bytes, not a Blob: under Node 20 (CI) jsdom's Blob has no stream(), which Response needs.
    return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  }));
  // Holds the next fetch until release().
  (globalThis as { holdFetch?: () => void }).holdFetch = () => {
    gate = new Promise((r) => { release = r; });
  };
  vi.stubGlobal("caches", fakeCaches());
  vi.stubGlobal("Audio", class {
    src: string;
    loop = false;
    constructor(src: string) { this.src = src; }
    play = vi.fn(async () => {});
    pause() {}
    removeAttribute() {}
    load() {}
  });
  URL.createObjectURL = vi.fn(() => "blob:lobby");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  stopLobbyMusic(useVoiceStore);
  useVoiceStore.setState(initial, true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const alone = () => useVoiceStore.setState({
  connectedChannelId: "ch1",
  participants: [{ userId: "me", username: "me", isMuted: false, isDeafened: false }],
  channelParticipants: { ch1: [{ userId: "me", username: "me" }] },
});

describe("the lobby music", () => {
  it("doesn't ship with the app", () => {
    expect(existsSync(new URL("../../../public/lobby-music.mp3", import.meta.url))).toBe(false);
  });

  it("comes from the server the first time it plays, and is kept from then on", async () => {
    await lobbyMusic();
    await lobbyMusic();
    expect(fetches).toEqual([expect.stringMatching(/\/lobby-music\.mp3$/)]);
  });

  it("plays once it has loaded, if you are still alone", async () => {
    vi.useFakeTimers();
    alone();
    updateLobbyMusic(useVoiceStore);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(useVoiceStore.getState().lobbyMusicPlaying).toBe(true);
  });

  it("is called off when someone comes while it loads", async () => {
    vi.useFakeTimers();
    (globalThis as unknown as { holdFetch: () => void }).holdFetch();
    alone();
    updateLobbyMusic(useVoiceStore);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetches).toHaveLength(1);
    useVoiceStore.setState({ participants: [...useVoiceStore.getState().participants, { userId: "bob", username: "bob", isMuted: false, isDeafened: false }] });
    updateLobbyMusic(useVoiceStore);
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(useVoiceStore.getState().lobbyMusicPlaying).toBe(false);
  });
});
