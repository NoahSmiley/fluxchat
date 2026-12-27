import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RoomMusic, WSServerEvent } from "@/types/shared.js";

const handlers: ((e: WSServerEvent) => void)[] = [];
vi.mock("@/lib/ws.js", () => ({
  gateway: { on: vi.fn((fn: (e: WSServerEvent) => void) => handlers.push(fn)), onConnect: vi.fn(), send: vi.fn() },
}));
vi.mock("@/lib/api/index.js", () => ({
  getRoomMusic: vi.fn(async () => ({ current: null, queue: [], serverTime: 0, requests: false, library: true })),
  getMusicClock: vi.fn(async () => ({ now: Date.now() })),
  searchLibrary: vi.fn(),
  searchYouTube: vi.fn(),
  getStreamGrant: vi.fn(async () => ({ url: "x", quality: "original", startMs: 0, bitrate: 1 })),
  addToRoomQueue: vi.fn(),
}));
/** The voice store as far as the music follows it: the call's output volume and deafen. */
const voice = vi.hoisted(() => {
  type Voice = { audioSettings: { speakerVolume: number }; isDeafened: boolean; serverDeafened: boolean };
  const fresh = (): Voice => ({ audioSettings: { speakerVolume: 0.5 }, isDeafened: false, serverDeafened: false });
  let state = fresh();
  const listeners = new Set<(s: Voice) => void>();
  return {
    getState: () => state,
    subscribe: (fn: (s: Voice) => void) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    set(patch: Partial<Voice>) {
      state = { ...state, ...patch };
      listeners.forEach((fn) => fn(state));
    },
    reset() {
      state = fresh();
    },
  };
});
vi.mock("@/stores/voice/store.js", () => ({ useVoiceStore: voice }));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useMusicStore } from "@/stores/music/index.js";
import { RoomPlayer } from "@/stores/music/player.js";

const track = (id: string) => ({ id, title: id, artist: "A", quality: { lossless: true } });
const playing: RoomMusic = {
  current: {
    entry: { id: "e1", source: "library", sourceId: "t1", title: "Song", artist: "Band", durationMs: 1000, addedBy: "u", addedByName: "u", art: "http://x/art" },
    startedAt: Date.now() + 1000, pausedAt: null, loading: false,
  },
  queue: [], serverTime: Date.now(), requests: false, library: true, share: false,
};
const emit = (event: WSServerEvent) => handlers.forEach((fn) => fn(event));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(gateway.send).mockClear();
  voice.reset();
});

afterEach(() => {
  useMusicStore.getState().detach();
  vi.useRealTimers();
});

describe("the music store", () => {
  it("searches again when the room's music comes from another server", async () => {
    vi.mocked(api.searchLibrary).mockResolvedValueOnce({ tracks: [track("noahs")], status: "ok" });
    vi.mocked(api.searchYouTube).mockResolvedValue({ videos: [], library: [], fromLink: false });
    useMusicStore.getState().attach("vc");
    emit({ type: "music_state", channelId: "vc", state: { ...playing, current: null, server: "noah" } });
    useMusicStore.getState().setQuery("song");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["noahs"]);

    vi.mocked(api.searchLibrary).mockResolvedValueOnce({ tracks: [track("trevors")], status: "ok" });
    emit({ type: "music_state", channelId: "vc", state: { ...playing, current: null, server: "trevor" } });
    expect(useMusicStore.getState().library).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["trevors"]);
    expect(useMusicStore.getState().query).toBe("song");
    vi.mocked(api.searchLibrary).mockReset();
    vi.mocked(api.searchYouTube).mockReset();
  });

  it("follows its room's music, not another room's, and says what we listen to", async () => {
    useMusicStore.getState().attach("vc");
    emit({ type: "music_state", channelId: "other", state: playing });
    expect(useMusicStore.getState().room).toBeNull();
    emit({ type: "music_state", channelId: "vc", state: playing });
    expect(useMusicStore.getState().room?.current?.entry.title).toBe("Song");
    expect(gateway.send).toHaveBeenCalledWith({
      type: "update_activity",
      activity: { name: "Song", activityType: "listening", artist: "Band", albumArt: "http://x/art", durationMs: 1000 },
    });
    useMusicStore.getState().detach();
    expect(gateway.send).toHaveBeenLastCalledWith({ type: "update_activity", activity: null });
    expect(useMusicStore.getState().room).toBeNull();
  });

  it("searches the library as you type and YouTube once you stop, dropping stale answers", async () => {
    useMusicStore.getState().attach("vc");
    vi.mocked(api.searchLibrary).mockImplementation(async (_c, q) => ({ tracks: [track(`lib-${q}`)], status: "ok" }));
    let answerYouTube: (v: Awaited<ReturnType<typeof api.searchYouTube>>) => void = () => {};
    vi.mocked(api.searchYouTube).mockImplementation(() => new Promise((r) => { answerYouTube = r; }));

    useMusicStore.getState().setQuery("harder");
    await vi.advanceTimersByTimeAsync(150);
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["lib-harder"]);
    expect(api.searchYouTube).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(api.searchYouTube).toHaveBeenCalledWith("vc", "harder");
    expect(useMusicStore.getState().youtubeSearching).toBe(true);
    // YouTube found the library's copy of a song too: it joins the library's results once.
    answerYouTube({ videos: [{ id: "v1", title: "V", channel: "C", thumbnail: "t" }], library: [track("lib-harder"), track("lib-other")], fromLink: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["lib-harder", "lib-other"]);
    expect(useMusicStore.getState().youtube.map((v) => v.id)).toEqual(["v1"]);

    // A new query: YouTube's old answer goes at once, and an answer to the old query is dropped.
    useMusicStore.getState().setQuery("everlong");
    expect(useMusicStore.getState().youtube).toEqual([]);
    expect(useMusicStore.getState().youtubeSearching).toBe(true);
    await vi.advanceTimersByTimeAsync(800);
    const stale = answerYouTube;
    useMusicStore.getState().setQuery("everlong live");
    await vi.advanceTimersByTimeAsync(150);
    stale({ videos: [{ id: "old", title: "Old", channel: "C", thumbnail: "t" }], library: [], fromLink: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(useMusicStore.getState().youtube.map((v) => v.id)).not.toContain("old");
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["lib-everlong live"]);
  });

  it("asks a library still being read again by itself, until it answers or a minute has passed", async () => {
    useMusicStore.getState().attach("vc");
    vi.mocked(api.searchYouTube).mockClear();
    vi.mocked(api.searchYouTube).mockResolvedValue({ videos: [], library: [], fromLink: false });
    vi.mocked(api.searchLibrary).mockClear();
    vi.mocked(api.searchLibrary).mockResolvedValue({ tracks: [], status: "loading" });
    useMusicStore.getState().setQuery("harder");
    await vi.advanceTimersByTimeAsync(150);
    expect(useMusicStore.getState().libraryStatus).toBe("loading");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(api.searchLibrary).toHaveBeenCalledTimes(3);
    // Read now: the next ask finds it, and nothing more is asked.
    vi.mocked(api.searchLibrary).mockResolvedValue({ tracks: [track("lib-harder")], status: "ok" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(useMusicStore.getState().libraryStatus).toBe("ok");
    expect(useMusicStore.getState().library.map((t) => t.id)).toEqual(["lib-harder"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.searchLibrary).toHaveBeenCalledTimes(4);
    // YouTube's half was asked once.
    expect(api.searchYouTube).toHaveBeenCalledTimes(1);

    // One that isn't answering is asked again too, quietly, for a minute and no more.
    vi.mocked(api.searchLibrary).mockClear();
    vi.mocked(api.searchLibrary).mockRejectedValue(new Error("502"));
    useMusicStore.getState().setQuery("everlong");
    await vi.advanceTimersByTimeAsync(150);
    expect(useMusicStore.getState().libraryStatus).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(70_000);
    const asked = vi.mocked(api.searchLibrary).mock.calls.length;
    expect(asked).toBeGreaterThanOrEqual(30);
    expect(asked).toBeLessThanOrEqual(32);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.mocked(api.searchLibrary).mock.calls.length).toBe(asked);
  });

  it("stops asking about a query once there is another", async () => {
    useMusicStore.getState().attach("vc");
    vi.mocked(api.searchYouTube).mockResolvedValue({ videos: [], library: [], fromLink: false });
    vi.mocked(api.searchLibrary).mockClear();
    vi.mocked(api.searchLibrary).mockResolvedValue({ tracks: [], status: "loading" });
    useMusicStore.getState().setQuery("harder");
    await vi.advanceTimersByTimeAsync(2_200);
    useMusicStore.getState().setQuery("");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.mocked(api.searchLibrary).mock.calls.every((c) => c[1] === "harder")).toBe(true);
    expect(vi.mocked(api.searchLibrary).mock.calls.length).toBe(2);
  });

  it("shows the server's word when an addition is turned down", async () => {
    useMusicStore.getState().attach("vc");
    vi.mocked(api.addToRoomQueue).mockRejectedValueOnce(new Error("You have 50 tracks waiting already"));
    await useMusicStore.getState().add("library", "t1");
    expect(useMusicStore.getState().error).toBe("You have 50 tracks waiting already");
    vi.mocked(api.addToRoomQueue).mockResolvedValueOnce(playing);
    await useMusicStore.getState().add("library", "t1", true);
    expect(api.addToRoomQueue).toHaveBeenLastCalledWith("vc", { source: "library", id: "t1", playNow: true });
    expect(useMusicStore.getState().error).toBeNull();
  });

  it("plays the music under the call's output volume, silent while deafened by anyone", async () => {
    const master = vi.spyOn(RoomPlayer.prototype, "setMaster");
    useMusicStore.getState().attach("vc");
    await vi.advanceTimersByTimeAsync(0);
    expect(master).toHaveBeenLastCalledWith(0.5);
    voice.set({ audioSettings: { speakerVolume: 1.4 } });
    expect(master).toHaveBeenLastCalledWith(1.4);
    voice.set({ isDeafened: true });
    expect(master).toHaveBeenLastCalledWith(0);
    voice.set({ isDeafened: false, serverDeafened: true });
    expect(master).toHaveBeenLastCalledWith(0);
    voice.set({ serverDeafened: false });
    expect(master).toHaveBeenLastCalledWith(1.4);
    // Out of the room, nothing follows.
    useMusicStore.getState().detach();
    const calls = master.mock.calls.length;
    voice.set({ audioSettings: { speakerVolume: 0.2 } });
    expect(master.mock.calls.length).toBe(calls);
    master.mockRestore();
  });

  it("keeps volume matching on unless turned off on this computer, and tells the player", () => {
    expect(useMusicStore.getState().matching).toBe(true);
    const matching = vi.spyOn(RoomPlayer.prototype, "setMatching");
    useMusicStore.getState().attach("vc");
    expect(matching).toHaveBeenLastCalledWith(true);
    useMusicStore.getState().setMatching(false);
    expect(matching).toHaveBeenLastCalledWith(false);
    expect(localStorage.getItem("flux-music-matching")).toBe("false");
    useMusicStore.getState().setMatching(true);
    expect(localStorage.getItem("flux-music-matching")).toBe("true");
    matching.mockRestore();
  });
});
