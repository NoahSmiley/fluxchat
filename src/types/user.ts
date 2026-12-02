import type { RingStyle } from "./server.js";

export interface ActivityInfo {
  name: string;
  activityType: "playing" | "listening";
  artist?: string;
  albumArt?: string;
  durationMs?: number;
  progressMs?: number;
}

export type PresenceStatus = "online" | "idle" | "dnd" | "invisible" | "offline";

/** The signed-in user. The session endpoint omits the fields marked optional below; a profile update fills them in. */
export interface SessionUser {
  id: string;
  email: string;
  username: string;
  image?: string | null;
  ringStyle: RingStyle;
  ringSpin: boolean;
  status?: PresenceStatus;
  introSoundUrl?: string | null;
  exitSoundUrl?: string | null;
  steamId?: string | null;
  ringPatternSeed?: number | null;
  bannerCss?: string | null;
  bannerPatternSeed?: number | null;
}

/** Response of PATCH /users/me. */
export type UserProfile = Required<SessionUser>;

/** Body of PATCH /users/me; `null` clears a field. */
export interface ProfileUpdate {
  username?: string;
  image?: string | null;
  ringStyle?: RingStyle;
  ringSpin?: boolean;
  steamId?: string | null;
  introSoundAttachmentId?: string | null;
  exitSoundAttachmentId?: string | null;
  /** A data: URL of the cropped header image. */
  bannerCss?: string | null;
}

export interface SpotifyAccount {
  linked: boolean;
  displayName?: string;
}

export interface ListeningSession {
  id: string;
  voiceChannelId: string;
  hostUserId: string;
  currentTrackUri?: string;
  currentTrackPositionMs: number;
  isPlaying: number;
  createdAt: string;
  updatedAt: string;
}

export interface QueueItem {
  id: string;
  sessionId: string;
  trackUri: string;
  trackName: string;
  trackArtist: string;
  trackAlbum?: string;
  trackImageUrl?: string;
  trackDurationMs: number;
  addedByUserId: string;
  position: number;
  createdAt: string;
  source: string;
}

export interface SpotifyTrack {
  uri: string;
  name: string;
  artists: { name: string }[];
  album: { name: string; images: { url: string; width: number; height: number }[] };
  duration_ms: number;
}

export interface YouTubeTrack {
  id: string;
  title: string;
  channel: string;
  thumbnail: string;
  durationMs: number;
}
