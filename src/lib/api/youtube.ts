import type { YouTubeTrack } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { get, getStoredToken } from "./base.js";

export const searchYouTubeTracks = (q: string) =>
  get<{ tracks: YouTubeTrack[] }>(`/youtube/search?q=${encodeURIComponent(q)}`);

/** An <audio> src can't send headers, so the stream URL carries the token itself. */
export function getYouTubeAudioUrl(videoId: string): string {
  const token = getStoredToken();
  return `${API_BASE}/youtube/audio/${videoId}${token ? `?token=${token}` : ""}`;
}
