import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";

export interface NowPlaying {
  source: "spotify" | "youtube";
  name: string;
  artist: string;
  albumArtUrl: string | undefined;
}

/** The jam session's current track; YouTube wins while a video is loaded. */
export function useNowPlaying(): NowPlaying | null {
  const youtubeTrack = useYouTubeStore((s) => s.youtubeTrack);
  const spotifyTrack = useSpotifyStore((s) => s.playerState?.track_window.current_track ?? null);
  if (youtubeTrack) {
    return { source: "youtube", name: youtubeTrack.name, artist: youtubeTrack.artist, albumArtUrl: youtubeTrack.imageUrl };
  }
  if (spotifyTrack) {
    return {
      source: "spotify",
      name: spotifyTrack.name,
      artist: spotifyTrack.artists.map((a) => a.name).join(", "),
      albumArtUrl: spotifyTrack.album.images[0]?.url,
    };
  }
  return null;
}
