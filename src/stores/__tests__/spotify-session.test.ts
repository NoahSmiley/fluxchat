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
import { makeQueueItem, makeSession, resetSpotifyStores } from "./spotify-fakes.js";
import { resetLoadSessionDebounce } from "@/stores/spotify/session.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";

const mockedApi = vi.mocked(api);
const mockedGateway = vi.mocked(gateway);

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLoadSessionDebounce();
    resetSpotifyStores(useSpotifyStore, useYouTubeStore);
  });

  // ── Session State Transitions ──

  describe("session state transitions", () => {
    describe("leaveSession", () => {
      it("clears session state", () => {
        useSpotifyStore.setState({
          session: makeSession(),
          queue: [makeQueueItem()],
          isHost: true,
          playerState: {
            paused: false,
            position: 50000,
            duration: 200000,
            track_window: { current_track: null },
          },
        });

        useSpotifyStore.getState().leaveSession();

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
        expect(useSpotifyStore.getState().playerState).toBeNull();
      });

      it("sends activity null via gateway", () => {
        useSpotifyStore.setState({ session: makeSession() });

        useSpotifyStore.getState().leaveSession();

        expect(mockedGateway.send).toHaveBeenCalledWith({
          type: "update_activity",
          activity: null,
        });
      });
    });

    describe("endSession", () => {
      it("does nothing without session", async () => {
        useSpotifyStore.setState({ session: null });

        await useSpotifyStore.getState().endSession();

        expect(mockedApi.deleteListeningSession).not.toHaveBeenCalled();
      });

      it("calls API to delete session", async () => {
        const session = makeSession();
        useSpotifyStore.setState({ session });

        await useSpotifyStore.getState().endSession();

        expect(mockedApi.deleteListeningSession).toHaveBeenCalledWith("session1");
      });

      it("clears all session state", async () => {
        useSpotifyStore.setState({
          session: makeSession(),
          queue: [makeQueueItem(), makeQueueItem({ id: "qi2" })],
          isHost: true,
          playerState: {
            paused: false,
            position: 0,
            duration: 200000,
            track_window: { current_track: null },
          },
        });

        await useSpotifyStore.getState().endSession();

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
        expect(useSpotifyStore.getState().playerState).toBeNull();
      });

      it("sends activity null via gateway", async () => {
        useSpotifyStore.setState({ session: makeSession() });

        await useSpotifyStore.getState().endSession();

        expect(mockedGateway.send).toHaveBeenCalledWith({
          type: "update_activity",
          activity: null,
        });
      });

      it("still clears state if API call fails", async () => {
        useSpotifyStore.setState({
          session: makeSession(),
          queue: [makeQueueItem()],
          isHost: true,
        });
        mockedApi.deleteListeningSession.mockRejectedValue(new Error("Server error"));

        await useSpotifyStore.getState().endSession();

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
      });
    });

    describe("loadSession", () => {
      it("sets session and queue when session exists", async () => {
        const session = makeSession();
        const queue = [makeQueueItem()];
        mockedApi.getListeningSession.mockResolvedValue({ session, queue });

        await useSpotifyStore.getState().loadSession("vc1");

        expect(useSpotifyStore.getState().session).toEqual(session);
        expect(useSpotifyStore.getState().queue).toEqual(queue);
      });

      it("sets isHost when current user is host", async () => {
        const session = makeSession({ hostUserId: "my-user-id" });
        mockedApi.getListeningSession.mockResolvedValue({ session, queue: [] });

        await useSpotifyStore.getState().loadSession("vc1");

        expect(useSpotifyStore.getState().isHost).toBe(true);
      });

      it("sets isHost false when current user is not host", async () => {
        const session = makeSession({ hostUserId: "other-user" });
        mockedApi.getListeningSession.mockResolvedValue({ session, queue: [] });

        await useSpotifyStore.getState().loadSession("vc1");

        expect(useSpotifyStore.getState().isHost).toBe(false);
      });

      it("clears state when no session exists", async () => {
        useSpotifyStore.setState({
          session: makeSession(),
          queue: [makeQueueItem()],
          isHost: true,
        });
        mockedApi.getListeningSession.mockResolvedValue({ session: null, queue: [] });

        await useSpotifyStore.getState().loadSession("vc1");

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
      });

      it("clears state on error", async () => {
        useSpotifyStore.setState({
          session: makeSession(),
          queue: [makeQueueItem()],
          isHost: true,
        });
        mockedApi.getListeningSession.mockRejectedValue(new Error("Failed"));

        await useSpotifyStore.getState().loadSession("vc1");

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
      });
    });
  });
});
