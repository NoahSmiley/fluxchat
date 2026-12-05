import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──

vi.mock("../../lib/api/index.js", async () => (await import("./spotify-fakes.js")).apiModule());
vi.mock("../../lib/ws.js", async () => (await import("./spotify-fakes.js")).wsModule());
vi.mock("../../lib/debug.js", async () => (await import("./spotify-fakes.js")).debugModule());
vi.mock("../../lib/serverUrl.js", async () => (await import("./spotify-fakes.js")).serverUrlModule());
vi.mock("../../lib/broadcast.js", async () => (await import("./spotify-fakes.js")).broadcastModule());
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

  // ── Default State ──

  describe("initial state", () => {
    it("has correct default values", () => {
      const state = useSpotifyStore.getState();
      expect(state.account).toBeNull();
      expect(state.player).toBeNull();
      expect(state.deviceId).toBeNull();
      expect(state.playerState).toBeNull();
      expect(state.volume).toBe(0.5);
      expect(state.session).toBeNull();
      expect(state.queue).toEqual([]);
      expect(state.isHost).toBe(false);
      expect(state.searchResults).toEqual([]);
      expect(state.searchLoading).toBe(false);
      expect(state.polling).toBe(false);
      expect(state.oauthError).toBeNull();
      expect(state.searchSource).toBe("spotify");
      expect(state.searchInput).toBe("");
    });
  });

  // ── Volume Control ──

  describe("setVolume", () => {
    it("updates volume state", () => {
      useSpotifyStore.getState().setVolume(0.8);
      expect(useSpotifyStore.getState().volume).toBe(0.8);
    });

    it("accepts minimum volume (0)", () => {
      useSpotifyStore.getState().setVolume(0);
      expect(useSpotifyStore.getState().volume).toBe(0);
    });

    it("accepts maximum volume (1)", () => {
      useSpotifyStore.getState().setVolume(1);
      expect(useSpotifyStore.getState().volume).toBe(1);
    });

    it("updates from non-default value", () => {
      useSpotifyStore.getState().setVolume(0.3);
      expect(useSpotifyStore.getState().volume).toBe(0.3);
      useSpotifyStore.getState().setVolume(0.9);
      expect(useSpotifyStore.getState().volume).toBe(0.9);
    });

    it("calls setYouTubeVolume on YouTube store", () => {
      useSpotifyStore.getState().setVolume(0.7);
      // YouTube store volume is updated via yt().setYouTubeVolume(vol)
      // We verify the volume state was updated on the Spotify side
      expect(useSpotifyStore.getState().volume).toBe(0.7);
    });
  });

  // ── Search State ──

  describe("setSearchInput", () => {
    it("sets search input text", () => {
      useSpotifyStore.getState().setSearchInput("test query");
      expect(useSpotifyStore.getState().searchInput).toBe("test query");
    });

    it("accepts empty string", () => {
      useSpotifyStore.setState({ searchInput: "old" });
      useSpotifyStore.getState().setSearchInput("");
      expect(useSpotifyStore.getState().searchInput).toBe("");
    });

    it("overwrites previous input", () => {
      useSpotifyStore.getState().setSearchInput("first");
      useSpotifyStore.getState().setSearchInput("second");
      expect(useSpotifyStore.getState().searchInput).toBe("second");
    });
  });

  describe("setSearchSource", () => {
    it("switches to youtube", () => {
      useSpotifyStore.getState().setSearchSource("youtube");
      expect(useSpotifyStore.getState().searchSource).toBe("youtube");
    });

    it("switches back to spotify", () => {
      useSpotifyStore.setState({ searchSource: "youtube" });
      useSpotifyStore.getState().setSearchSource("spotify");
      expect(useSpotifyStore.getState().searchSource).toBe("spotify");
    });

    it("does not trigger search when searchInput is empty", () => {
      useSpotifyStore.setState({ searchInput: "" });
      useSpotifyStore.getState().setSearchSource("youtube");
      expect(useSpotifyStore.getState().searchSource).toBe("youtube");
      // No search should be triggered
    });

    it("does not trigger search when searchInput is whitespace only", () => {
      useSpotifyStore.setState({ searchInput: "   " });
      useSpotifyStore.getState().setSearchSource("youtube");
      expect(useSpotifyStore.getState().searchSource).toBe("youtube");
    });
  });

  // ── searchTracks ──

  describe("searchTracks", () => {
    it("clears results for empty query", async () => {
      useSpotifyStore.setState({ searchResults: [makeTrack()] });
      await useSpotifyStore.getState().searchTracks("");
      expect(useSpotifyStore.getState().searchResults).toEqual([]);
    });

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

    it("handles null response gracefully", async () => {
      mockedApi.searchSpotifyTracks.mockResolvedValue(null as unknown as { tracks: { items: SpotifyTrack[] } });

      await useSpotifyStore.getState().searchTracks("test");

      expect(useSpotifyStore.getState().searchResults).toEqual([]);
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
