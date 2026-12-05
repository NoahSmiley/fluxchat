import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──

vi.mock("../../lib/api/index.js", async () => (await import("./spotify-fakes.js")).apiModule());
vi.mock("../../lib/ws.js", async () => (await import("./spotify-fakes.js")).wsModule());
vi.mock("../../lib/debug.js", async () => (await import("./spotify-fakes.js")).debugModule());
vi.mock("../../lib/serverUrl.js", async () => (await import("./spotify-fakes.js")).serverUrlModule());
vi.mock("../../lib/broadcast.js", async () => (await import("./spotify-fakes.js")).broadcastModule());
vi.mock("../auth.js", async () => (await import("./spotify-fakes.js")).authModule());
vi.mock("../voice/store.js", async () => (await import("./spotify-fakes.js")).voiceStoreModule());

import { useSpotifyStore, type SpotifyPlayer } from "@/stores/spotify/index.js";
import { resetSpotifyStores } from "./spotify-fakes.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { gateway } from "@/lib/ws.js";

const mockedGateway = vi.mocked(gateway);

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSpotifyStores(useSpotifyStore, useYouTubeStore);
  });

  // ── disconnectPlayer ──

  describe("disconnectPlayer", () => {
    it("clears player-related state", () => {
      const mockPlayer = {
        disconnect: vi.fn(),
        connect: vi.fn(() => Promise.resolve(true)),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        getCurrentState: vi.fn(),
        setName: vi.fn(),
        getVolume: vi.fn(),
        setVolume: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        togglePlay: vi.fn(),
        seek: vi.fn(),
        previousTrack: vi.fn(),
        nextTrack: vi.fn(),
      };
      useSpotifyStore.setState({
        player: mockPlayer as unknown as SpotifyPlayer,
        deviceId: "device-123",
        playerState: {
          paused: false,
          position: 0,
          duration: 200000,
          track_window: { current_track: null },
        },
      });

      useSpotifyStore.getState().disconnectPlayer();

      expect(mockPlayer.disconnect).toHaveBeenCalled();
      expect(useSpotifyStore.getState().player).toBeNull();
      expect(useSpotifyStore.getState().deviceId).toBeNull();
      expect(useSpotifyStore.getState().playerState).toBeNull();
    });

    it("does nothing when no player exists", () => {
      useSpotifyStore.setState({ player: null });

      // Should not throw
      useSpotifyStore.getState().disconnectPlayer();

      expect(useSpotifyStore.getState().player).toBeNull();
    });
  });

  // ── updateActivity ──

  describe("updateActivity", () => {
    it("sends null activity when no playerState", () => {
      useSpotifyStore.setState({ playerState: null });
      // Ensure no YouTube track active
      useYouTubeStore.setState({ youtubeTrack: null, youtubePaused: true });

      useSpotifyStore.getState().updateActivity();

      expect(mockedGateway.send).toHaveBeenCalledWith({
        type: "update_activity",
        activity: null,
      });
    });

    it("sends null activity when playerState is paused", () => {
      useSpotifyStore.setState({
        playerState: {
          paused: true,
          position: 50000,
          duration: 200000,
          track_window: {
            current_track: {
              uri: "spotify:track:abc",
              name: "Track",
              artists: [{ name: "Artist" }],
              album: { name: "Album", images: [{ url: "art.jpg" }] },
              duration_ms: 200000,
            },
          },
        },
      });
      useYouTubeStore.setState({ youtubeTrack: null, youtubePaused: true });

      useSpotifyStore.getState().updateActivity();

      expect(mockedGateway.send).toHaveBeenCalledWith({
        type: "update_activity",
        activity: null,
      });
    });

    it("sends activity with track info when playing", () => {
      useSpotifyStore.setState({
        playerState: {
          paused: false,
          position: 50000,
          duration: 200000,
          track_window: {
            current_track: {
              uri: "spotify:track:abc",
              name: "Great Song",
              artists: [{ name: "Artist A" }, { name: "Artist B" }],
              album: {
                name: "Great Album",
                images: [{ url: "https://example.com/art.jpg" }],
              },
              duration_ms: 200000,
            },
          },
        },
      });
      useYouTubeStore.setState({ youtubeTrack: null, youtubePaused: true });

      useSpotifyStore.getState().updateActivity();

      expect(mockedGateway.send).toHaveBeenCalledWith({
        type: "update_activity",
        activity: {
          name: "Great Song",
          activityType: "listening",
          artist: "Artist A, Artist B",
          albumArt: "https://example.com/art.jpg",
          durationMs: 200000,
          progressMs: 50000,
        },
      });
    });

    it("sends null activity when no current track in track_window", () => {
      useSpotifyStore.setState({
        playerState: {
          paused: false,
          position: 0,
          duration: 0,
          track_window: { current_track: null },
        },
      });
      useYouTubeStore.setState({ youtubeTrack: null, youtubePaused: true });

      useSpotifyStore.getState().updateActivity();

      expect(mockedGateway.send).toHaveBeenCalledWith({
        type: "update_activity",
        activity: null,
      });
    });
  });
});
