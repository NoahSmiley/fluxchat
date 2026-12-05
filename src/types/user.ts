export interface ActivityInfo {
  name: string;
  activityType: "playing" | "listening";
  artist?: string;
  albumArt?: string;
  durationMs?: number;
  progressMs?: number;
}

export type PresenceStatus = "online" | "idle" | "dnd" | "invisible" | "offline";

/**
 * The signed-in user. The session endpoint sends every field; sign-in answers (SSO, test sign-up) only
 * the first four, which is why the rest are optional, and the app reads the session after signing in.
 */
export interface SessionUser {
  id: string;
  email: string;
  username: string;
  image?: string | null;
  status?: PresenceStatus;
  introSoundUrl?: string | null;
  exitSoundUrl?: string | null;
  bannerCss?: string | null;
}

/** Response of PATCH /users/me. */
export type UserProfile = Required<SessionUser>;

/**
 * Body of PATCH /users/me; `null` clears a field. Pictures go up as data: URLs, and the server keeps
 * them as files: the answer and everything after give their URLs.
 */
export interface ProfileUpdate {
  username?: string;
  image?: string | null;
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
