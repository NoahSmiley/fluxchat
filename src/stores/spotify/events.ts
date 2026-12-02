import type { WSServerEvent } from "@/types/shared.js";
import { dbg } from "@/lib/debug.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { playSpotifyTrack, youtubeTrackInfo } from "./playback.js";
import { leaveSession } from "./session.js";
import type { SpotifyStore } from "./types.js";

type PlaybackSyncEvent = Extract<WSServerEvent, { type: "spotify_playback_sync" }>;

const removeQueued = (store: SpotifyStore, trackUri: string) =>
  store.setState((s) => ({ queue: s.queue.filter((item) => item.trackUri !== trackUri) }));

/** Mirrors another member's play/pause/seek/skip on our player. */
function syncPlayback(store: SpotifyStore, event: PlaybackSyncEvent) {
  const { player } = store.getState();
  const youtube = useYouTubeStore.getState();
  const { action, trackUri, positionMs } = event;

  if (event.source === "youtube") {
    const info = () => trackUri && event.trackName
      ? { name: event.trackName, artist: event.trackArtist ?? "YouTube", imageUrl: event.trackImageUrl ?? "", durationMs: event.trackDurationMs ?? 0 }
      : trackUri ? youtubeTrackInfo(store, trackUri) : undefined;
    if ((action === "play" || action === "skip") && trackUri) {
      player?.pause();
      const trackInfo = info();
      if (action === "skip") removeQueued(store, trackUri);
      youtube.playYouTube(trackUri, trackInfo);
    } else if (action === "play") {
      youtube.resumeYouTube();
    } else if (action === "pause") {
      youtube.pauseYouTube();
    } else if (action === "seek" && positionMs != null) {
      youtube.seekYouTube(positionMs);
    }
    return;
  }

  if (action === "play" || action === "skip") youtube.stopYouTube();
  if (!player) return;
  if (action === "play" && trackUri) {
    void playSpotifyTrack(store, trackUri, positionMs);
  } else if (action === "play") {
    player.resume();
  } else if (action === "pause") {
    player.pause();
  } else if (action === "seek" && positionMs != null) {
    player.seek(positionMs);
  } else if (action === "skip" && trackUri) {
    removeQueued(store, trackUri);
    void playSpotifyTrack(store, trackUri);
  } else {
    dbg("spotify", "Unhandled playback sync", { action, trackUri });
  }
}

export function handleWSEvent(store: SpotifyStore, event: WSServerEvent) {
  const sessionId = store.getState().session?.id;
  switch (event.type) {
    case "spotify_queue_update":
      if (event.sessionId === sessionId) store.setState((s) => ({ queue: [...s.queue, event.queueItem] }));
      break;
    case "spotify_queue_remove":
      if (event.sessionId === sessionId) store.setState((s) => ({ queue: s.queue.filter((item) => item.id !== event.itemId) }));
      break;
    case "spotify_playback_sync":
      if (event.sessionId === sessionId) syncPlayback(store, event);
      break;
    case "spotify_session_ended":
      if (event.sessionId === sessionId) leaveSession(store);
      break;
  }
}
