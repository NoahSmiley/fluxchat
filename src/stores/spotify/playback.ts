import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useYouTubeStore, type YouTubeTrackInfo } from "@/stores/youtube.js";
import { ensureDeviceId, playOnDevice } from "./player.js";
import type { SpotifyStore } from "./types.js";

const youtube = () => useYouTubeStore.getState();

/** Display info for a YouTube video: from the session queue, else from our search results. */
export function youtubeTrackInfo(store: SpotifyStore, videoId: string): YouTubeTrackInfo | undefined {
  const queued = store.getState().queue.find((item) => item.trackUri === videoId);
  if (queued) {
    return { name: queued.trackName, artist: queued.trackArtist, imageUrl: queued.trackImageUrl ?? "", durationMs: queued.trackDurationMs };
  }
  const found = youtube().youtubeSearchResults.find((track) => track.id === videoId);
  return found && { name: found.title, artist: found.channel, imageUrl: found.thumbnail, durationMs: found.durationMs };
}

/** Sync messages carry YouTube metadata so other members need no lookup of their own. */
function trackMetadata(info: YouTubeTrackInfo | undefined) {
  return info && {
    trackName: info.name,
    trackArtist: info.artist,
    trackImageUrl: info.imageUrl,
    trackDurationMs: info.durationMs,
  };
}

export async function playSpotifyTrack(store: SpotifyStore, trackUri: string, positionMs?: number) {
  const deviceId = await ensureDeviceId(store);
  if (deviceId) await playOnDevice(deviceId, [trackUri], positionMs);
}

/** Our presence activity: the YouTube or Spotify track playing, or nothing. */
export function updateActivity(store: SpotifyStore) {
  const { youtubeTrack, youtubePaused, updateYouTubeActivity } = youtube();
  if (youtubeTrack && !youtubePaused) {
    updateYouTubeActivity();
    return;
  }
  const { playerState } = store.getState();
  const track = playerState?.track_window.current_track;
  if (!playerState || !track || playerState.paused) {
    gateway.send({ type: "update_activity", activity: null });
    return;
  }
  gateway.send({
    type: "update_activity",
    activity: {
      name: track.name,
      activityType: "listening",
      artist: track.artists.map((a) => a.name).join(", "),
      albumArt: track.album.images[0]?.url,
      durationMs: track.duration_ms,
      progressMs: playerState.position,
    },
  });
}

export async function play(store: SpotifyStore, trackUri?: string, source?: string) {
  const { session, player, queue, playerState } = store.getState();
  if (!session) return;

  if (!trackUri) {
    if (youtube().youtubeTrack) {
      youtube().resumeYouTube();
      gateway.send({ type: "spotify_playback_control", sessionId: session.id, action: "play", positionMs: Math.round(youtube().youtubeProgress), source: "youtube" });
      updateActivity(store);
    } else {
      player?.resume();
      gateway.send({ type: "spotify_playback_control", sessionId: session.id, action: "play", positionMs: playerState?.position ?? 0, source: "spotify" });
    }
    return;
  }

  const queued = queue.find((item) => item.trackUri === trackUri);
  const trackSource = source ?? queued?.source ?? "spotify";
  const info = trackSource === "youtube" ? youtubeTrackInfo(store, trackUri) : undefined;
  if (queued) {
    store.setState((s) => ({ queue: s.queue.filter((item) => item.trackUri !== trackUri) }));
    api.removeFromQueue(session.id, queued.id).catch(() => {});
  }
  gateway.send({
    type: "spotify_playback_control",
    sessionId: session.id,
    action: "play",
    trackUri,
    positionMs: 0,
    source: trackSource,
    ...trackMetadata(info),
  });

  if (trackSource === "youtube") {
    youtube().playYouTube(trackUri, info);
  } else {
    youtube().stopYouTube();
    await playSpotifyTrack(store, trackUri);
  }
}

export function pause(store: SpotifyStore) {
  const { session, player, playerState } = store.getState();
  if (!session) return;
  const { youtubeTrack, youtubePaused, youtubeProgress } = youtube();
  const youtubePlaying = !!youtubeTrack && !youtubePaused;

  gateway.send({
    type: "spotify_playback_control",
    sessionId: session.id,
    action: "pause",
    positionMs: youtubePlaying ? Math.round(youtubeProgress) : playerState?.position,
    source: youtubePlaying ? "youtube" : "spotify",
  });
  if (youtubePlaying) youtube().pauseYouTube();
  else player?.pause();
  updateActivity(store);
}

export async function skip(store: SpotifyStore, trackUri?: string) {
  const { session, player, queue } = store.getState();
  if (!session) return;

  const next = trackUri ? queue.find((item) => item.trackUri === trackUri) : queue[0];
  const nextUri = trackUri ?? next?.trackUri;
  if (!nextUri) {
    gateway.send({ type: "spotify_playback_control", sessionId: session.id, action: "pause", positionMs: 0, source: "spotify" });
    player?.pause();
    youtube().stopYouTube();
    store.setState({ playerState: null });
    gateway.send({ type: "update_activity", activity: null });
    return;
  }

  const nextSource = next?.source ?? "spotify";
  const info = nextSource === "youtube" && next
    ? { name: next.trackName, artist: next.trackArtist, imageUrl: next.trackImageUrl ?? "", durationMs: next.trackDurationMs }
    : undefined;
  gateway.send({
    type: "spotify_playback_control",
    sessionId: session.id,
    action: "skip",
    trackUri: nextUri,
    source: nextSource,
    ...trackMetadata(info),
  });
  // The server drops a skipped-to track from the queue itself.
  store.setState((s) => ({ queue: s.queue.filter((item) => item.trackUri !== nextUri) }));

  if (nextSource === "youtube") {
    player?.pause();
    youtube().playYouTube(nextUri, info);
  } else {
    youtube().stopYouTube();
    await playSpotifyTrack(store, nextUri);
  }
}

export function seek(store: SpotifyStore, ms: number) {
  const { session, player } = store.getState();
  if (!session) return;
  const onYouTube = !!youtube().youtubeTrack;
  gateway.send({ type: "spotify_playback_control", sessionId: session.id, action: "seek", positionMs: ms, source: onYouTube ? "youtube" : "spotify" });
  if (onYouTube) youtube().seekYouTube(ms);
  else player?.seek(ms);
}

export function setVolume(store: SpotifyStore, volume: number) {
  store.setState({ volume });
  store.getState().player?.setVolume(volume);
  youtube().setYouTubeVolume(volume);
}
