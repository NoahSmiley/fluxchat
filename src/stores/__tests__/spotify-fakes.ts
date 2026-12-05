/**
 * Shared by the Spotify store tests: the modules they mock, the state each test starts from, and
 * fixture builders. Imports nothing from the app at runtime, so the vi.mock factories can load it.
 */
import { vi } from "vitest";
import type { useSpotifyStore } from "@/stores/spotify/index.js";
import type { useYouTubeStore } from "@/stores/youtube.js";
import type { ListeningSession, QueueItem, SpotifyTrack } from "@/types/shared.js";

export const apiModule = (overrides: Record<string, unknown> = {}) => ({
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
  getSession: vi.fn(() => Promise.resolve(null)),
  ssoInitiate: vi.fn(),
  ssoPoll: vi.fn(),
  signOut: vi.fn(),
  updateUserProfile: vi.fn(),
  searchYouTubeTracks: vi.fn(() => Promise.resolve({ tracks: [] })),
  ...overrides,
});

export const wsModule = () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } });
export const debugModule = () => ({ dbg: vi.fn() });
export const serverUrlModule = () => ({ API_BASE: "/api", getGatewayUrl: vi.fn(() => "ws://localhost:3001/gateway") });
export const broadcastModule = () => ({ broadcastState: vi.fn(), onCommand: vi.fn(), isPopout: vi.fn(() => true) });
export const authModule = () => ({ useAuthStore: { getState: vi.fn(() => ({ user: { id: "my-user-id" } })) } });
export const voiceStoreModule = () => ({ useVoiceStore: { getState: vi.fn(() => ({ stopLobbyMusicAction: vi.fn() })) } });

/** Puts both stores back to a signed-out, idle state. */
export function resetSpotifyStores(spotify: typeof useSpotifyStore, youtube: typeof useYouTubeStore) {
  spotify.setState({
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
  youtube.setState({
    youtubeTrack: null,
    youtubeProgress: 0,
    youtubeDuration: 0,
    youtubePaused: true,
    youtubeSearchResults: [],
    searchLoading: false,
    searchError: null,
  });
}

export function makeQueueItem(overrides?: Partial<QueueItem>): QueueItem {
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

export function makeSession(overrides?: Partial<ListeningSession>): ListeningSession {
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

export function makeTrack(overrides?: Partial<SpotifyTrack>): SpotifyTrack {
  return {
    uri: "spotify:track:abc123",
    name: "Test Track",
    artists: [{ name: "Test Artist" }],
    album: {
      name: "Test Album",
      images: [{ url: "https://example.com/art.jpg", width: 300, height: 300 }],
    },
    duration_ms: 210000,
    ...overrides,
  };
}
