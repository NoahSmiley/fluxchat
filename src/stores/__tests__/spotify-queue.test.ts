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
import { makeQueueItem, makeSession, makeTrack, resetSpotifyStores } from "./spotify-fakes.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import * as api from "@/lib/api/index.js";

const mockedApi = vi.mocked(api);

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSpotifyStores(useSpotifyStore, useYouTubeStore);
  });

  // ── Queue Management ──

  describe("queue management", () => {
    describe("addTrackToQueue", () => {
      it("does nothing without active session", async () => {
        useSpotifyStore.setState({ session: null });

        await useSpotifyStore.getState().addTrackToQueue(makeTrack());

        expect(mockedApi.addToQueue).not.toHaveBeenCalled();
      });

      it("calls API with correct payload when session is active", async () => {
        const session = makeSession();
        useSpotifyStore.setState({ session });
        const track = makeTrack();

        await useSpotifyStore.getState().addTrackToQueue(track);

        expect(mockedApi.addToQueue).toHaveBeenCalledWith(session.id, {
          trackUri: track.uri,
          trackName: track.name,
          trackArtist: "Test Artist",
          trackAlbum: track.album.name,
          trackImageUrl: track.album.images[0].url,
          trackDurationMs: track.duration_ms,
        });
      });

      it("joins multiple artist names", async () => {
        const session = makeSession();
        useSpotifyStore.setState({ session });
        const track = makeTrack({
          artists: [{ name: "Artist A" }, { name: "Artist B" }, { name: "Artist C" }],
        });

        await useSpotifyStore.getState().addTrackToQueue(track);

        expect(mockedApi.addToQueue).toHaveBeenCalledWith(
          session.id,
          expect.objectContaining({
            trackArtist: "Artist A, Artist B, Artist C",
          }),
        );
      });
    });

    describe("removeFromQueue", () => {
      it("does nothing without active session", async () => {
        useSpotifyStore.setState({ session: null });

        await useSpotifyStore.getState().removeFromQueue("qi1");

        expect(mockedApi.removeFromQueue).not.toHaveBeenCalled();
      });

      it("optimistically removes item from queue", async () => {
        const session = makeSession();
        const items = [
          makeQueueItem({ id: "qi1", trackName: "Track 1" }),
          makeQueueItem({ id: "qi2", trackName: "Track 2" }),
          makeQueueItem({ id: "qi3", trackName: "Track 3" }),
        ];
        useSpotifyStore.setState({ session, queue: items });

        await useSpotifyStore.getState().removeFromQueue("qi2");

        const remaining = useSpotifyStore.getState().queue;
        expect(remaining).toHaveLength(2);
        expect(remaining.map((q) => q.id)).toEqual(["qi1", "qi3"]);
      });

      it("calls API removeFromQueue", async () => {
        const session = makeSession();
        useSpotifyStore.setState({
          session,
          queue: [makeQueueItem({ id: "qi1" })],
        });

        await useSpotifyStore.getState().removeFromQueue("qi1");

        expect(mockedApi.removeFromQueue).toHaveBeenCalledWith("session1", "qi1");
      });

      it("handles removing non-existent item gracefully", async () => {
        const session = makeSession();
        const items = [makeQueueItem({ id: "qi1" })];
        useSpotifyStore.setState({ session, queue: items });

        await useSpotifyStore.getState().removeFromQueue("nonexistent");

        // Original item should still be there
        expect(useSpotifyStore.getState().queue).toHaveLength(1);
      });
    });

    describe("queue state via setState", () => {
      it("can set queue directly", () => {
        const items = [
          makeQueueItem({ id: "qi1", position: 0 }),
          makeQueueItem({ id: "qi2", position: 1 }),
        ];
        useSpotifyStore.setState({ queue: items });
        expect(useSpotifyStore.getState().queue).toHaveLength(2);
        expect(useSpotifyStore.getState().queue[0].id).toBe("qi1");
        expect(useSpotifyStore.getState().queue[1].id).toBe("qi2");
      });

      it("clearing queue sets empty array", () => {
        useSpotifyStore.setState({ queue: [makeQueueItem()] });
        useSpotifyStore.setState({ queue: [] });
        expect(useSpotifyStore.getState().queue).toEqual([]);
      });
    });
  });
});
