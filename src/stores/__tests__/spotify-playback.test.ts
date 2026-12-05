import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──

vi.mock("../../lib/api/index.js", async () => (await import("./spotify-fakes.js")).apiModule({ removeFromQueue: vi.fn(() => Promise.resolve({ success: true })) }));
vi.mock("../../lib/ws.js", async () => (await import("./spotify-fakes.js")).wsModule());
vi.mock("../../lib/debug.js", async () => (await import("./spotify-fakes.js")).debugModule());
vi.mock("../../lib/serverUrl.js", async () => (await import("./spotify-fakes.js")).serverUrlModule());
vi.mock("../../lib/broadcast.js", async () => (await import("./spotify-fakes.js")).broadcastModule());
vi.mock("../auth.js", async () => (await import("./spotify-fakes.js")).authModule());
vi.mock("../voice/store.js", async () => (await import("./spotify-fakes.js")).voiceStoreModule());

import { useSpotifyStore } from "@/stores/spotify/index.js";
import { makeQueueItem, makeSession, resetSpotifyStores } from "./spotify-fakes.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { gateway } from "@/lib/ws.js";

const mockedGateway = vi.mocked(gateway);

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSpotifyStores(useSpotifyStore, useYouTubeStore);
  });

  // ── pause action ──

  describe("pause", () => {
    it("does nothing without active session", () => {
      useSpotifyStore.setState({ session: null });

      useSpotifyStore.getState().pause();

      expect(mockedGateway.send).not.toHaveBeenCalled();
    });

    it("sends pause control event via gateway", () => {
      const session = makeSession({ id: "s1" });
      useSpotifyStore.setState({
        session,
        playerState: {
          paused: false,
          position: 45000,
          duration: 200000,
          track_window: { current_track: null },
        },
      });

      useSpotifyStore.getState().pause();

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "spotify_playback_control",
          sessionId: "s1",
          action: "pause",
        }),
      );
    });
  });

  // ── seek action ──

  describe("seek", () => {
    it("does nothing without active session", () => {
      useSpotifyStore.setState({ session: null });

      useSpotifyStore.getState().seek(60000);

      expect(mockedGateway.send).not.toHaveBeenCalled();
    });

    it("sends seek control event via gateway", () => {
      const session = makeSession({ id: "s1" });
      useSpotifyStore.setState({ session });

      useSpotifyStore.getState().seek(60000);

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "spotify_playback_control",
          sessionId: "s1",
          action: "seek",
          positionMs: 60000,
        }),
      );
    });
  });

  // ── play action (partial — only non-SDK parts) ──

  describe("play", () => {
    it("does nothing without active session", async () => {
      useSpotifyStore.setState({ session: null });

      await useSpotifyStore.getState().play("spotify:track:abc");

      expect(mockedGateway.send).not.toHaveBeenCalled();
    });

    it("sends playback control event when playing a new track", async () => {
      const session = makeSession({ id: "s1" });
      useSpotifyStore.setState({ session, queue: [] });

      await useSpotifyStore.getState().play("spotify:track:abc");

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "spotify_playback_control",
          sessionId: "s1",
          action: "play",
          trackUri: "spotify:track:abc",
          positionMs: 0,
        }),
      );
    });

    it("removes played track from queue optimistically", async () => {
      const session = makeSession({ id: "s1" });
      const queueItems = [
        makeQueueItem({ id: "qi1", trackUri: "spotify:track:abc", trackName: "First" }),
        makeQueueItem({ id: "qi2", trackUri: "spotify:track:def", trackName: "Second" }),
      ];
      useSpotifyStore.setState({ session, queue: queueItems });

      await useSpotifyStore.getState().play("spotify:track:abc");

      const remaining = useSpotifyStore.getState().queue;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].trackUri).toBe("spotify:track:def");
    });
  });

  // ── skip action ──

  describe("skip", () => {
    it("does nothing without session", async () => {
      useSpotifyStore.setState({ session: null });

      await useSpotifyStore.getState().skip();

      expect(mockedGateway.send).not.toHaveBeenCalled();
    });

    it("sends pause and clears state when queue is empty and no trackUri", async () => {
      const session = makeSession({ id: "s1" });
      useSpotifyStore.setState({ session, queue: [] });

      await useSpotifyStore.getState().skip();

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "spotify_playback_control",
          sessionId: "s1",
          action: "pause",
          positionMs: 0,
        }),
      );
      expect(useSpotifyStore.getState().playerState).toBeNull();
    });

    it("sends skip event for next track in queue", async () => {
      const session = makeSession({ id: "s1" });
      const queueItems = [
        makeQueueItem({ id: "qi1", trackUri: "spotify:track:next", source: "spotify" }),
      ];
      useSpotifyStore.setState({ session, queue: queueItems });

      await useSpotifyStore.getState().skip();

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "spotify_playback_control",
          sessionId: "s1",
          action: "skip",
          trackUri: "spotify:track:next",
          source: "spotify",
        }),
      );
    });

    it("removes skipped-to track from queue", async () => {
      const session = makeSession({ id: "s1" });
      const queueItems = [
        makeQueueItem({ id: "qi1", trackUri: "spotify:track:first" }),
        makeQueueItem({ id: "qi2", trackUri: "spotify:track:second" }),
      ];
      useSpotifyStore.setState({ session, queue: queueItems });

      await useSpotifyStore.getState().skip();

      const remaining = useSpotifyStore.getState().queue;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].trackUri).toBe("spotify:track:second");
    });

    it("skips to specific trackUri when provided", async () => {
      const session = makeSession({ id: "s1" });
      const queueItems = [
        makeQueueItem({ id: "qi1", trackUri: "spotify:track:first", source: "spotify" }),
        makeQueueItem({ id: "qi2", trackUri: "spotify:track:second", source: "spotify" }),
      ];
      useSpotifyStore.setState({ session, queue: queueItems });

      await useSpotifyStore.getState().skip("spotify:track:second");

      expect(mockedGateway.send).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "skip",
          trackUri: "spotify:track:second",
        }),
      );
      // Should remove the track we skipped to from queue
      const remaining = useSpotifyStore.getState().queue;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].trackUri).toBe("spotify:track:first");
    });
  });
});
