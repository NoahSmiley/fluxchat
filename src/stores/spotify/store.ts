import { create } from "zustand";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { startOAuthFlow } from "./account.js";
import { handleWSEvent } from "./events.js";
import { pause, play, seek, setVolume, skip, updateActivity } from "./playback.js";
import { connectPlayer, disconnectPlayer, ensureDeviceId, initializeSDK } from "./player.js";
import { searchTracks, setSearchSource } from "./search.js";
import { addTrackToQueue, endSession, leaveSession, loadSession, removeFromQueue, startSession } from "./session.js";
import type { SpotifyState } from "./types.js";

let listeningToGateway = false;

export const useSpotifyStore = create<SpotifyState>()((set, get, store) => ({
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
  searchSource: "spotify",
  searchInput: "",

  loadAccount: async () => {
    try {
      const account = await api.getSpotifyAuthInfo();
      set({ account });
      if (account.linked) initializeSDK(store);
    } catch (e) {
      dbg("spotify", "Loading the Spotify account failed", e);
      set({ account: null });
    }
    if (!listeningToGateway) {
      listeningToGateway = true;
      gateway.on((event) => get().handleWSEvent(event));
    }
  },

  startOAuthFlow: () => startOAuthFlow(store),

  unlinkAccount: async () => {
    disconnectPlayer(store);
    await api.unlinkSpotify();
    set({ account: { linked: false } });
  },

  initializeSDK: () => initializeSDK(store),
  connectPlayer: () => connectPlayer(store),
  disconnectPlayer: () => disconnectPlayer(store),
  ensureDeviceId: () => ensureDeviceId(store),
  updateActivity: () => updateActivity(store),

  searchTracks: (query) => searchTracks(store, query),
  setSearchInput: (searchInput) => set({ searchInput }),
  setSearchSource: (source) => setSearchSource(store, source),

  startSession: (voiceChannelId) => startSession(store, voiceChannelId),
  loadSession: (voiceChannelId) => loadSession(store, voiceChannelId),
  leaveSession: () => leaveSession(store),
  endSession: () => endSession(store),
  addTrackToQueue: (track) => addTrackToQueue(store, track),
  removeFromQueue: (itemId) => removeFromQueue(store, itemId),

  play: (trackUri, source) => play(store, trackUri, source),
  pause: () => pause(store),
  skip: (trackUri) => void skip(store, trackUri),
  seek: (ms) => seek(store, ms),
  setVolume: (volume) => setVolume(store, volume),

  handleWSEvent: (event) => handleWSEvent(store, event),
}));
