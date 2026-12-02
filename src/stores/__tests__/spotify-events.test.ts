import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ──

vi.mock("../../lib/api/index.js", () => ({
  getSpotifyAuthInfo: vi.fn(),
  getSpotifyToken: vi.fn(() => Promise.resolve({ accessToken: "fake-token" })),
  initSpotifyAuth: vi.fn(),
  unlinkSpotify: vi.fn(),
  searchSpotifyTracks: vi.fn(),
  createListeningSession: vi.fn(),
  getListeningSession: vi.fn(),
  deleteListeningSession: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  getStoredToken: vi.fn(() => null),
  setStoredToken: vi.fn(),
  getSession: vi.fn(() => Promise.resolve(null)),
  ssoInitiate: vi.fn(),
  ssoPoll: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn(),
  searchYouTubeTracks: vi.fn(() => Promise.resolve({ tracks: [] })),
}));

vi.mock("../../lib/ws.js", () => ({
  gateway: {
    send: vi.fn(),
    on: vi.fn(),
    onConnect: vi.fn(),
  },
}));

vi.mock("../../lib/debug.js", () => ({
  dbg: vi.fn(),
}));

vi.mock("../../lib/serverUrl.js", () => ({
  API_BASE: "/api",
  getGatewayUrl: vi.fn(() => "ws://localhost:3001/gateway"),
}));

vi.mock("../../lib/broadcast.js", () => ({
  broadcastState: vi.fn(),
  onCommand: vi.fn(),
  isPopout: vi.fn(() => true),
}));

vi.mock("../auth.js", () => ({
  useAuthStore: {
    getState: vi.fn(() => ({
      user: { id: "my-user-id" },
    })),
  },
}));

vi.mock("../voice/store.js", () => ({
  useVoiceStore: {
    getState: vi.fn(() => ({
      stopLobbyMusicAction: vi.fn(),
    })),
  },
}));

import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { gateway } from "@/lib/ws.js";
import type { QueueItem, ListeningSession, WSServerEvent } from "@/types/shared.js";
import type { SpotifyPlayer } from "@/stores/spotify/index.js";

const mockedGateway = vi.mocked(gateway);

// ── Helpers ──

function makeQueueItem(overrides?: Partial<QueueItem>): QueueItem {
  return {
    id: "qi1",
    sessionId: "session1",
    trackUri: "spotify:track:abc123",
    trackName: "Test Track",
    trackArtist: "Test Artist",
    trackAlbum: "Test Album",
    trackImageUrl: "https://example.com/art.jpg",
    trackDurationMs: 210000,
    addedByUserId: "user1",
    position: 0,
    createdAt: "2025-01-01T00:00:00Z",
    source: "spotify",
    ...overrides,
  };
}

function makeSession(overrides?: Partial<ListeningSession>): ListeningSession {
  return {
    id: "session1",
    voiceChannelId: "vc1",
    hostUserId: "my-user-id",
    currentTrackUri: undefined,
    currentTrackPositionMs: 0,
    isPlaying: 0,
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z",
    ...overrides,
  };
}

// ── Test Suite ──

describe("useSpotifyStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSpotifyStore.setState({
      account: null,

      player: null,
      deviceId: null,
      playerState: null,
      volume: 0.5,
      session: null,
      queue: [],
      isHost: false,
      searchResults: [],
      searchLoading: false,
      polling: false,
      oauthError: null,
      searchSource: "spotify" as const,
      searchInput: "",
    });
    useYouTubeStore.setState({
      youtubeTrack: null,
      youtubeProgress: 0,
      youtubeDuration: 0,
      youtubePaused: true,
      youtubeSearchResults: [],
      searchLoading: false,
      searchError: null,
    });
  });

  // ── WebSocket Event Handling ──

  describe("handleWSEvent", () => {
    describe("spotify_queue_update", () => {
      it("appends queue item when session matches", () => {
        const session = makeSession({ id: "s1" });
        useSpotifyStore.setState({ session });
        const newItem = makeQueueItem({ id: "qi-new", sessionId: "s1" });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_update",
          sessionId: "s1",
          voiceChannelId: "vc1",
          queueItem: newItem,
        });

        expect(useSpotifyStore.getState().queue).toHaveLength(1);
        expect(useSpotifyStore.getState().queue[0]).toEqual(newItem);
      });

      it("appends to existing queue", () => {
        const session = makeSession({ id: "s1" });
        const existingItem = makeQueueItem({ id: "qi1", sessionId: "s1" });
        useSpotifyStore.setState({ session, queue: [existingItem] });
        const newItem = makeQueueItem({ id: "qi2", sessionId: "s1", trackName: "Second" });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_update",
          sessionId: "s1",
          voiceChannelId: "vc1",
          queueItem: newItem,
        });

        expect(useSpotifyStore.getState().queue).toHaveLength(2);
        expect(useSpotifyStore.getState().queue[1].id).toBe("qi2");
      });

      it("ignores event for different session", () => {
        const session = makeSession({ id: "s1" });
        useSpotifyStore.setState({ session, queue: [] });
        const newItem = makeQueueItem({ id: "qi1", sessionId: "s2" });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_update",
          sessionId: "s2",
          voiceChannelId: "vc1",
          queueItem: newItem,
        });

        expect(useSpotifyStore.getState().queue).toEqual([]);
      });

      it("ignores event when no session is active", () => {
        useSpotifyStore.setState({ session: null, queue: [] });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_update",
          sessionId: "s1",
          voiceChannelId: "vc1",
          queueItem: makeQueueItem(),
        });

        expect(useSpotifyStore.getState().queue).toEqual([]);
      });
    });

    describe("spotify_queue_remove", () => {
      it("removes item from queue when session matches", () => {
        const session = makeSession({ id: "s1" });
        const items = [
          makeQueueItem({ id: "qi1", sessionId: "s1" }),
          makeQueueItem({ id: "qi2", sessionId: "s1" }),
        ];
        useSpotifyStore.setState({ session, queue: items });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_remove",
          voiceChannelId: "vc1",
          sessionId: "s1",
          itemId: "qi1",
        });

        expect(useSpotifyStore.getState().queue).toHaveLength(1);
        expect(useSpotifyStore.getState().queue[0].id).toBe("qi2");
      });

      it("ignores event for different session", () => {
        const session = makeSession({ id: "s1" });
        const items = [makeQueueItem({ id: "qi1", sessionId: "s1" })];
        useSpotifyStore.setState({ session, queue: items });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_remove",
          voiceChannelId: "vc1",
          sessionId: "s2",
          itemId: "qi1",
        });

        expect(useSpotifyStore.getState().queue).toHaveLength(1);
      });

      it("handles removing non-existent item", () => {
        const session = makeSession({ id: "s1" });
        const items = [makeQueueItem({ id: "qi1", sessionId: "s1" })];
        useSpotifyStore.setState({ session, queue: items });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_queue_remove",
          voiceChannelId: "vc1",
          sessionId: "s1",
          itemId: "nonexistent",
        });

        expect(useSpotifyStore.getState().queue).toHaveLength(1);
      });
    });

    describe("spotify_session_ended", () => {
      it("clears session state when session matches", () => {
        const session = makeSession({ id: "s1" });
        useSpotifyStore.setState({
          session,
          queue: [makeQueueItem()],
          isHost: true,
        });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_session_ended",
          voiceChannelId: "vc1",
          sessionId: "s1",
        });

        expect(useSpotifyStore.getState().session).toBeNull();
        expect(useSpotifyStore.getState().queue).toEqual([]);
        expect(useSpotifyStore.getState().isHost).toBe(false);
        expect(useSpotifyStore.getState().playerState).toBeNull();
      });

      it("sends activity null via gateway", () => {
        const session = makeSession({ id: "s1" });
        useSpotifyStore.setState({ session });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_session_ended",
          voiceChannelId: "vc1",
          sessionId: "s1",
        });

        expect(mockedGateway.send).toHaveBeenCalledWith({
          type: "update_activity",
          activity: null,
        });
      });

      it("ignores event for different session", () => {
        const session = makeSession({ id: "s1" });
        useSpotifyStore.setState({
          session,
          queue: [makeQueueItem()],
          isHost: true,
        });

        useSpotifyStore.getState().handleWSEvent({
          type: "spotify_session_ended",
          voiceChannelId: "vc1",
          sessionId: "s2",
        });

        // State should remain unchanged
        expect(useSpotifyStore.getState().session).toEqual(session);
        expect(useSpotifyStore.getState().queue).toHaveLength(1);
        expect(useSpotifyStore.getState().isHost).toBe(true);
      });
    });

    describe("spotify_playback_sync", () => {
      type Sync = Extract<WSServerEvent, { type: "spotify_playback_sync" }>;
      const sync = (fields: Partial<Sync>) =>
        useSpotifyStore.getState().handleWSEvent({ type: "spotify_playback_sync", sessionId: "s1", voiceChannelId: "vc1", action: "play", ...fields });

      const makePlayer = () => ({ pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), seek: vi.fn(async (_ms: number) => {}) });
      const makeYouTube = () => ({
        playYouTube: vi.fn((_videoId: string, _info?: unknown) => {}),
        resumeYouTube: vi.fn(() => {}),
        pauseYouTube: vi.fn(() => {}),
        seekYouTube: vi.fn((_ms: number) => {}),
        stopYouTube: vi.fn(() => {}),
      });
      let player: ReturnType<typeof makePlayer>;
      let youtube: ReturnType<typeof makeYouTube>;

      beforeEach(() => {
        player = makePlayer();
        youtube = makeYouTube();
        useYouTubeStore.setState(youtube);
        useSpotifyStore.setState({ session: makeSession({ id: "s1" }), player: player as unknown as SpotifyPlayer });
      });

      it("plays a YouTube track with the metadata the sender attached", () => {
        sync({ trackUri: "vid1", source: "youtube", trackName: "Song", trackArtist: "Band", trackImageUrl: "img", trackDurationMs: 1000 });

        expect(player.pause).toHaveBeenCalled();
        expect(youtube.playYouTube).toHaveBeenCalledWith("vid1", { name: "Song", artist: "Band", imageUrl: "img", durationMs: 1000 });
      });

      it("skips to a queued YouTube track using its queue entry", () => {
        useSpotifyStore.setState({
          queue: [makeQueueItem({ id: "q1", trackUri: "vid2", source: "youtube", trackName: "Queued", trackArtist: "Chan", trackImageUrl: undefined, trackDurationMs: 2000 })],
        });
        sync({ action: "skip", trackUri: "vid2", source: "youtube" });

        expect(youtube.playYouTube).toHaveBeenCalledWith("vid2", { name: "Queued", artist: "Chan", imageUrl: "", durationMs: 2000 });
        expect(useSpotifyStore.getState().queue).toEqual([]);
      });

      it("pauses, resumes and seeks YouTube audio", () => {
        sync({ action: "pause", source: "youtube" });
        sync({ action: "play", source: "youtube" });
        sync({ action: "seek", source: "youtube", positionMs: 4000 });

        expect(youtube.pauseYouTube).toHaveBeenCalled();
        expect(youtube.resumeYouTube).toHaveBeenCalled();
        expect(youtube.seekYouTube).toHaveBeenCalledWith(4000);
      });

      it("mirrors pause, resume and seek on the Spotify player", () => {
        sync({ action: "pause", source: "spotify" });
        sync({ action: "play", source: "spotify" });
        sync({ action: "seek", source: "spotify", positionMs: 4000 });

        expect(player.pause).toHaveBeenCalled();
        expect(player.resume).toHaveBeenCalled();
        expect(player.seek).toHaveBeenCalledWith(4000);
        expect(youtube.stopYouTube).toHaveBeenCalledTimes(1);
      });

      it("starts a synced Spotify track on our device at the sent position", async () => {
        const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 204 }));
        vi.stubGlobal("fetch", fetchMock);
        useSpotifyStore.setState({ deviceId: "dev1" });
        sync({ trackUri: "spotify:track:x", positionMs: 5000, source: "spotify" });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toContain("device_id=dev1");
        expect(JSON.parse(init.body as string)).toEqual({ uris: ["spotify:track:x"], position_ms: 5000 });
        vi.unstubAllGlobals();
      });

      it("ignores other sessions", () => {
        useSpotifyStore.getState().handleWSEvent({ type: "spotify_playback_sync", sessionId: "other", voiceChannelId: "vc1", action: "pause" });
        expect(player.pause).not.toHaveBeenCalled();
      });
    });
  });
});
