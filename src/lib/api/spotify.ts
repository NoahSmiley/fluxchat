import type { ListeningSession, QueueItem, SpotifyAccount, SpotifyTrack } from "@/types/shared.js";
import { del, get, post } from "./base.js";

export const getSpotifyAuthInfo = () => get<SpotifyAccount>("/spotify/auth-info");

export const initSpotifyAuth = (codeVerifier: string) =>
  post<{ state: string; redirectUri: string }>("/spotify/init-auth", { codeVerifier });

export const getSpotifyToken = () => get<{ accessToken: string }>("/spotify/token");

export const unlinkSpotify = () => post<{ success: boolean }>("/spotify/unlink");

export const searchSpotifyTracks = (q: string) =>
  get<{ tracks: { items: SpotifyTrack[] } }>(`/spotify/search?q=${encodeURIComponent(q)}`);

export const createListeningSession = (voiceChannelId: string) =>
  post<{ sessionId: string; existing?: boolean }>("/spotify/sessions", { voiceChannelId });

export const getListeningSession = (voiceChannelId: string) =>
  get<{ session: ListeningSession | null; queue: QueueItem[] }>(`/spotify/sessions/channel/${voiceChannelId}`);

export const addToQueue = (sessionId: string, track: {
  trackUri: string;
  trackName: string;
  trackArtist: string;
  trackAlbum?: string;
  trackImageUrl?: string;
  trackDurationMs: number;
  source?: string;
}) => post<{ id: string }>(`/spotify/sessions/${sessionId}/queue`, track);

export const removeFromQueue = (sessionId: string, itemId: string) =>
  del<{ success: boolean }>(`/spotify/sessions/${sessionId}/queue/${itemId}`);

export const deleteListeningSession = (sessionId: string) =>
  del<{ success: boolean }>(`/spotify/sessions/${sessionId}/end`);
