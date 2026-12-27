import type { LibraryTrack, RoomMusic, StreamGrant, YouTubeVideo } from "@/types/shared.js";
import { del, get, post } from "./base.js";
import type { ServerChoice } from "./voice.js";

const room = (channelId: string) => `/music/rooms/${channelId}`;
const q = (query: string) => `?q=${encodeURIComponent(query)}`;

/** The server's clock, for measuring ours against it. */
export const getMusicClock = () => get<{ now: number }>("/music/clock");

/** The servers rooms can have their music from, the one used when nobody chose first. */
export const getMusicServers = () => get<ServerChoice[]>("/music/servers");

export const getRoomMusic = (channelId: string) => get<RoomMusic>(room(channelId));

/** `off`: the server has no library; `unavailable`: it hasn't been able to read it yet. */
export const searchLibrary = (channelId: string, query: string) =>
  get<{ tracks: LibraryTrack[]; status: "ok" | "off" | "loading" | "unavailable" }>(`${room(channelId)}/search${q(query)}`);

/** YouTube's videos; one of a song the library has comes back in `library` instead (unless linked). */
export const searchYouTube = (channelId: string, query: string) =>
  get<{ videos: YouTubeVideo[]; library: LibraryTrack[]; fromLink: boolean }>(`${room(channelId)}/youtube${q(query)}`);

export const addToRoomQueue = (channelId: string, track: { source: "library" | "youtube"; id: string; playNow?: boolean }) =>
  post<RoomMusic>(`${room(channelId)}/queue`, track);

export const removeFromRoomQueue = (channelId: string, entryId: string) =>
  del<RoomMusic>(`${room(channelId)}/queue/${entryId}`);

export const controlRoomMusic = (
  channelId: string,
  control: { action: "play" | "pause" | "seek" | "skip"; positionMs?: number; entryId?: string },
) => post<RoomMusic>(`${room(channelId)}/control`, control);

/** `canOpus`: whether this player plays Ogg Opus; one that can't always gets the lossless feed. */
export const getStreamGrant = (channelId: string, entryId: string, quality: "opus" | "lossless", canOpus: boolean) =>
  post<StreamGrant>(`${room(channelId)}/stream`, { entryId, quality, canOpus });

