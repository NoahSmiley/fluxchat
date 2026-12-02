import type { StoreApi } from "zustand";
import type { SpotifyAccount, ListeningSession, QueueItem, SpotifyTrack, WSServerEvent } from "@/types/shared.js";

/** Spotify Web Playback SDK (https://sdk.scdn.co/spotify-player.js), as far as we use it. */
export interface SpotifyPlayerState {
  paused: boolean;
  position: number;
  duration: number;
  track_window: {
    current_track: {
      uri: string;
      name: string;
      artists: { name: string }[];
      album: { name: string; images: { url: string }[] };
      duration_ms: number;
    } | null;
  };
}

interface SpotifyPlayerEvents {
  ready: { device_id: string };
  not_ready: { device_id: string };
  player_state_changed: SpotifyPlayerState | null;
  initialization_error: { message: string };
  authentication_error: { message: string };
  account_error: { message: string };
  playback_error: { message: string };
}

export type SpotifyPlayerEvent = keyof SpotifyPlayerEvents;

export interface SpotifyPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener<E extends SpotifyPlayerEvent>(event: E, callback: (data: SpotifyPlayerEvents[E]) => void): boolean;
  removeListener(event: SpotifyPlayerEvent): boolean;
  setVolume(volume: number): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
}

declare global {
  interface Window {
    Spotify?: {
      Player: new (options: {
        name: string;
        getOAuthToken: (callback: (token: string) => void) => void;
        volume?: number;
      }) => SpotifyPlayer;
    };
    onSpotifyWebPlaybackSDKReady?: () => void;
    /** Survive Vite HMR re-evaluating the store, so dev reloads keep one player device. */
    __fluxSpotifyPlayer?: SpotifyPlayer | null;
    __fluxSpotifyDeviceId?: string | null;
  }
}

export type MusicSource = "spotify" | "youtube";

export interface SpotifyState {
  account: SpotifyAccount | null;
  player: SpotifyPlayer | null;
  deviceId: string | null;
  playerState: SpotifyPlayerState | null;
  volume: number;
  session: ListeningSession | null;
  queue: QueueItem[];
  isHost: boolean;
  searchResults: SpotifyTrack[];
  searchLoading: boolean;
  /** Waiting for the OAuth flow in the browser to link the account. */
  polling: boolean;
  oauthError: string | null;
  searchSource: MusicSource;
  searchInput: string;

  loadAccount: () => Promise<void>;
  startOAuthFlow: () => Promise<void>;
  unlinkAccount: () => Promise<void>;
  initializeSDK: () => void;
  connectPlayer: () => void;
  disconnectPlayer: () => void;
  /** The SDK device id, reconnecting the player if needed; null if it never comes up. */
  ensureDeviceId: () => Promise<string | null>;
  updateActivity: () => void;
  searchTracks: (query: string) => Promise<void>;
  startSession: (voiceChannelId: string) => Promise<void>;
  loadSession: (voiceChannelId: string) => Promise<void>;
  leaveSession: () => void;
  endSession: () => Promise<void>;
  addTrackToQueue: (track: SpotifyTrack) => Promise<void>;
  removeFromQueue: (itemId: string) => Promise<void>;
  /** Plays `trackUri` for the whole session, or resumes without one. */
  play: (trackUri?: string, source?: string) => Promise<void>;
  pause: () => void;
  /** Skips to `trackUri`, or the head of the queue. */
  skip: (trackUri?: string) => void;
  seek: (ms: number) => void;
  setVolume: (vol: number) => void;
  handleWSEvent: (event: WSServerEvent) => void;
  setSearchInput: (input: string) => void;
  setSearchSource: (source: MusicSource) => void;
}

export type SpotifyStore = StoreApi<SpotifyState>;
