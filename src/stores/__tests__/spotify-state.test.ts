import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──

vi.mock("../../lib/api/index.js", async () => (await import("./spotify-fakes.js")).apiModule());
vi.mock("../../lib/ws.js", async () => (await import("./spotify-fakes.js")).wsModule());
vi.mock("../../lib/debug.js", async () => (await import("./spotify-fakes.js")).debugModule());
vi.mock("../auth.js", async () => (await import("./spotify-fakes.js")).authModule());
vi.mock("../voice/store.js", async () => (await import("./spotify-fakes.js")).voiceStoreModule());

import { useSpotifyStore } from "@/stores/spotify/index.js";
import { makeTrack, resetSpotifyStores } from "./spotify-fakes.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import * as api from "@/lib/api/index.js";
import type { SpotifyTrack } from "@/types/shared.js";

const mockedApi = vi.mocked(api);

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSpotifyStores(useSpotifyStore, useYouTubeStore);
  });

  // ── Volume Control ──

  describe("setVolume", () => {
    it("updates volume state", () => {
      useSpotifyStore.getState().setVolume(0.8);
      expect(useSpotifyStore.getState().volume).toBe(0.8);
    });
  });

  // ── Search State ──

  describe("setSearchInput", () => {
    it("sets search input text", () => {
      useSpotifyStore.getState().setSearchInput("test query");
      expect(useSpotifyStore.getState().searchInput).toBe("test query");
    });
  });

  describe("setSearchSource", () => {
    it("switches to youtube", () => {
      useSpotifyStore.getState().setSearchSource("youtube");
      expect(useSpotifyStore.getState().searchSource).toBe("youtube");
    });
  });

  // ── searchTracks ──

  describe("searchTracks", () => {
    it("clears results for whitespace-only query", async () => {
      useSpotifyStore.setState({ searchResults: [makeTrack()] });
      await useSpotifyStore.getState().searchTracks("   ");
      expect(useSpotifyStore.getState().searchResults).toEqual([]);
      expect(mockedApi.searchSpotifyTracks).not.toHaveBeenCalled();
    });

    it("sets searchLoading during search", async () => {
      let resolveSearch: (v: { tracks: { items: SpotifyTrack[] } }) => void;
      mockedApi.searchSpotifyTracks.mockReturnValue(new Promise((r) => { resolveSearch = r; }));

      const promise = useSpotifyStore.getState().searchTracks("test");
      expect(useSpotifyStore.getState().searchLoading).toBe(true);

      resolveSearch!({ tracks: { items: [] } });
      await promise;
      expect(useSpotifyStore.getState().searchLoading).toBe(false);
    });

    it("populates searchResults on success", async () => {
      const tracks = [makeTrack(), makeTrack({ uri: "spotify:track:def456", name: "Second Track" })];
      mockedApi.searchSpotifyTracks.mockResolvedValue({ tracks: { items: tracks } });

      await useSpotifyStore.getState().searchTracks("test query");

      expect(useSpotifyStore.getState().searchResults).toEqual(tracks);
      expect(useSpotifyStore.getState().searchLoading).toBe(false);
    });

    it("clears searchResults on error", async () => {
      useSpotifyStore.setState({ searchResults: [makeTrack()] });
      mockedApi.searchSpotifyTracks.mockRejectedValue(new Error("Network error"));

      await useSpotifyStore.getState().searchTracks("failing query");

      expect(useSpotifyStore.getState().searchResults).toEqual([]);
      expect(useSpotifyStore.getState().searchLoading).toBe(false);
    });
  });
});
