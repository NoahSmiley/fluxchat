import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import type { SpotifyTrack } from "@/types/shared.js";
import { playSpotifyTrack } from "./playback.js";
import type { SpotifyStore } from "./types.js";

/** The voice channel view asks on every tab switch; repeats within this window are skipped. */
const LOAD_DEBOUNCE_MS = 2000;
let lastLoad: { channelId: string; at: number } | null = null;

/** Lets the next loadSession through regardless of the debounce (also used by tests). */
export function resetLoadSessionDebounce() {
  lastLoad = null;
}

function stopPlayback(store: SpotifyStore) {
  store.getState().player?.pause();
  useYouTubeStore.getState().stopYouTube();
}

function clearSession(store: SpotifyStore) {
  store.setState({ session: null, queue: [], isHost: false, playerState: null });
  gateway.send({ type: "update_activity", activity: null });
}

export async function startSession(store: SpotifyStore, voiceChannelId: string) {
  import("@/stores/voice/store.js").then((mod) => mod.useVoiceStore.getState().stopLobbyMusicAction());
  stopPlayback(store);
  store.setState({ playerState: null, queue: [], searchResults: [], searchInput: "" });
  useYouTubeStore.setState({ youtubeSearchResults: [] });
  await api.createListeningSession(voiceChannelId);
  resetLoadSessionDebounce();
  await loadSession(store, voiceChannelId);
}

export async function loadSession(store: SpotifyStore, voiceChannelId: string) {
  const now = Date.now();
  if (lastLoad?.channelId === voiceChannelId && now - lastLoad.at < LOAD_DEBOUNCE_MS) return;
  lastLoad = { channelId: voiceChannelId, at: now };

  try {
    const { session, queue } = await api.getListeningSession(voiceChannelId);
    if (!session) {
      store.setState({ session: null, queue: [], isHost: false });
      return;
    }
    const { useAuthStore } = await import("@/stores/auth.js");
    const alreadyLoaded = store.getState().session?.id === session.id;
    store.setState({ session, queue, isHost: session.hostUserId === useAuthStore.getState().user?.id });

    // Joining a session mid-track: start where everyone else is now.
    if (!alreadyLoaded && session.isPlaying && session.currentTrackUri) {
      const elapsed = Math.max(0, Date.now() - new Date(session.updatedAt).getTime());
      await playSpotifyTrack(store, session.currentTrackUri, session.currentTrackPositionMs + elapsed);
    }
  } catch (e) {
    dbg("spotify", "Loading the listening session failed", e);
    store.setState({ session: null, queue: [], isHost: false });
  }
}

/** Stops our playback and forgets the session; the session itself goes on for everyone else. */
export function leaveSession(store: SpotifyStore) {
  stopPlayback(store);
  clearSession(store);
}

export async function endSession(store: SpotifyStore) {
  const { session } = store.getState();
  if (!session) return;
  stopPlayback(store);
  try {
    await api.deleteListeningSession(session.id);
  } catch (e) {
    dbg("spotify", "Ending the listening session failed", e);
  }
  clearSession(store);
}

export async function addTrackToQueue(store: SpotifyStore, track: SpotifyTrack) {
  const { session } = store.getState();
  if (!session) return;
  await api.addToQueue(session.id, {
    trackUri: track.uri,
    trackName: track.name,
    trackArtist: track.artists.map((a) => a.name).join(", "),
    trackAlbum: track.album.name,
    trackImageUrl: track.album.images[0]?.url,
    trackDurationMs: track.duration_ms,
  });
}

export async function removeFromQueue(store: SpotifyStore, itemId: string) {
  const { session } = store.getState();
  if (!session) return;
  store.setState((s) => ({ queue: s.queue.filter((item) => item.id !== itemId) }));
  await api.removeFromQueue(session.id, itemId);
}
