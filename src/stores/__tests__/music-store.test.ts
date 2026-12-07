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
vi.mock("@/stores/voice/store.js", () => ({
  useVoiceStore: { getState: () => ({ isDeafened: false }), subscribe: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useMusicStore } from "@/stores/music/index.js";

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
});

afterEach(() => {
  useMusicStore.getState().detach();
  vi.useRealTimers();
});

describe("the music store", () => {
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
});
