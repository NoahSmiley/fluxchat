import type {
  Attachment, Channel, CreateChannelRequest, CustomEmoji, DMChannel, DMMessage, Embed, EmojiFavorites, Gif, GifPage, GifStatus,
  ListeningSession, MemberRole, MemberWithUser, Message, MessagesPage, NotificationSettings, PaginatedResponse, Poll,
  ProfileUpdate, QueueItem, Reaction, ReadState, ReorderItem, Server, ServerWithRole, SessionUser, SoundboardSound,
  SpotifyAccount, SpotifyTrack, Sticker, Thread, UpdateChannelRequest, UpdateServerRequest, UserProfile, YouTubeTrack
} from "@/types/shared.js";
import type { AuditLogPage } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { authHeaders, cursorQuery, del, get, getStoredToken, patch, post, put, setStoredToken } from "./base.js";

export { getStoredToken } from "./base.js";
export * from "./dmKeys.js";
export * from "./voice.js";

interface SsoInitiateResponse {
  code: string;
  expiresAt: string;
  loginUrl: string;
}

interface SsoPollResponse {
  status?: string;
  user?: SessionUser;
  token?: string;
}

export const ssoInitiate = () => post<SsoInitiateResponse>("/auth/sso/initiate");

export async function ssoPoll(code: string) {
  const result = await post<SsoPollResponse>("/auth/sso/poll", { code });
  if (result.token) setStoredToken(result.token);
  return result;
}

/**
 * Development only: signs in through the server's test-signup route, which exists only when the
 * server runs with a `test-` or `e2e-` auth secret. The UI that calls this is compiled out of
 * release builds.
 */
export async function localSignIn(username: string) {
  const result = await post<{ user: SessionUser; token: string }>("/auth/test-signup", {
    email: `${username.toLowerCase()}@flux.local`,
    username,
  });
  setStoredToken(result.token);
  return result.user;
}

export async function signOut() {
  try {
    await post("/auth/sign-out");
  } finally {
    setStoredToken(null);
  }
}

/** The current user, or null when signed out. */
export async function getSession(): Promise<SessionUser | null> {
  const res = await fetch(`${API_BASE}/auth/get-session`, { credentials: "include", headers: authHeaders() });
  if (!res.ok) return null;
  const session: { user: SessionUser } | null = await res.json();
  return session?.user ?? null;
}

export const updateUserProfile = (update: ProfileUpdate) => patch<UserProfile>("/users/me", update);

export const getServers = () => get<ServerWithRole[]>("/servers");

export const updateServer = (serverId: string, update: UpdateServerRequest) =>
  patch<Server>(`/servers/${serverId}`, update);

export const leaveServer = (serverId: string) => del(`/servers/${serverId}/members/me`);

export const getServerMembers = (serverId: string) => get<MemberWithUser[]>(`/servers/${serverId}/members`);

export const updateMemberRole = (userId: string, role: MemberRole) => patch(`/members/${userId}/role`, { role });

export const getChannels = (serverId: string) => get<Channel[]>(`/servers/${serverId}/channels`);

export const createChannel = (serverId: string, channel: CreateChannelRequest) =>
  post<Channel>(`/servers/${serverId}/channels`, channel);

export const updateChannel = (serverId: string, channelId: string, update: UpdateChannelRequest) =>
  patch<Channel>(`/servers/${serverId}/channels/${channelId}`, update);

export const deleteChannel = (serverId: string, channelId: string) =>
  del(`/servers/${serverId}/channels/${channelId}`);

export const reorderChannels = (serverId: string, items: ReorderItem[]) =>
  put(`/servers/${serverId}/channels/reorder`, { items });

export const createRoom = (serverId: string, name: string) =>
  createChannel(serverId, { name, type: "voice", isRoom: true });

export const acceptKnock = (serverId: string, roomId: string, userId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/accept-knock`, { userId });

export const inviteToRoom = (serverId: string, roomId: string, userId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/invite`, { userId });

export const moveUserToRoom = (serverId: string, roomId: string, userId: string, targetChannelId: string) =>
  post(`/servers/${serverId}/rooms/${roomId}/move`, { userId, targetChannelId });

export const getCustomEmojis = (serverId: string) => get<CustomEmoji[]>(`/servers/${serverId}/emojis`);

export const createCustomEmoji = (serverId: string, emoji: { name: string; attachmentId: string }) =>
  post<CustomEmoji>(`/servers/${serverId}/emojis`, emoji);

export const deleteCustomEmoji = (serverId: string, emojiId: string) => del(`/servers/${serverId}/emojis/${emojiId}`);

export const getEmojiFavorites = () => get<EmojiFavorites>("/me/emoji-favorites");

export const addStandardFavorite = (emoji: string) => post("/me/emoji-favorites/standard", { emoji });

export const removeStandardFavorite = (emoji: string) => del("/me/emoji-favorites/standard", { emoji });

export const addCustomFavorite = (emojiId: string) => post(`/me/emoji-favorites/custom/${emojiId}`);

export const removeCustomFavorite = (emojiId: string) => del(`/me/emoji-favorites/custom/${emojiId}`);

export const getMessages = (channelId: string, cursor?: string) =>
  get<MessagesPage>(`/channels/${channelId}/messages${cursorQuery(cursor)}`);

interface ServerSearchOptions {
  q?: string;
  senderId?: string;
  channelId?: string;
  has?: string;
  mentionsUsername?: string;
  before?: string;
  on?: string;
  after?: string;
}

/** The options go out as query parameters in snake case: senderId is sender_id. */
export function searchServerMessages(serverId: string, options: ServerSearchOptions) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value) params.set(key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), value);
  }
  return get<{ items: Message[] }>(`/servers/${serverId}/messages/search?${params}`);
}

export const getReactions = (messageIds: string[]) => get<Reaction[]>(`/messages/reactions?ids=${messageIds.join(",")}`);

/** Where you have read every text channel and DM to, with what is unread since. */
export const getReadStates = () => get<ReadState[]>("/me/read-states");

/** The gateway's `ack`, for when it is down. */
export const ackChannel = (channelId: string, messageId: string) => post(`/channels/${channelId}/ack`, { messageId });

export const getNotificationSettings = () =>
  get<{ settings: NotificationSettings; stored: boolean }>("/me/notification-settings");

export const putNotificationSettings = (settings: NotificationSettings) => put("/me/notification-settings", settings);

export const getDMChannels = () => get<DMChannel[]>("/dms");

export const createDM = (userId: string) => post<DMChannel>("/dms", { userId });

export const getDMMessages = (dmChannelId: string, cursor?: string) =>
  get<PaginatedResponse<DMMessage>>(`/dms/${dmChannelId}/messages${cursorQuery(cursor)}`);

/**
 * The newest messages of a DM, to decrypt and search here: the server can't read them, so what is
 * searched for isn't sent (docs/E2EE.md, "Links and search").
 */
export const searchDMMessages = (dmChannelId: string) =>
  get<{ items: DMMessage[] }>(`/dms/${dmChannelId}/messages/search`);

/** Uploads via XHR (fetch has no upload progress); `onProgress` receives 0-100. */
export function uploadFile(file: File, onProgress?: (pct: number) => void): Promise<Attachment> {
  const body = new FormData();
  body.append("file", file);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/upload`);
    const token = getStoredToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.((e.loaded / e.total) * 100);
    };
    xhr.onload = () => {
      if (xhr.status === 200) resolve(JSON.parse(xhr.responseText));
      else reject(new Error(`Upload failed: ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("Upload failed"));
    xhr.send(body);
  });
}

export function getFileUrl(id: string, filename: string): string {
  return `${API_BASE}/files/${id}/${encodeURIComponent(filename)}`;
}

/** The embed for one link (null when it shows nothing or the request fails). */
export async function getLinkPreview(url: string): Promise<Embed | null> {
  try {
    return await get<Embed | null>(`/link-preview?url=${encodeURIComponent(url)}`);
  } catch {
    return null;
  }
}

export const getSpotifyAuthInfo = () => get<SpotifyAccount>("/spotify/auth-info");

export const initSpotifyAuth = (codeVerifier: string) =>
  post<{ state: string }>("/spotify/init-auth", { codeVerifier });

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

export const searchYouTubeTracks = (q: string) =>
  get<{ tracks: YouTubeTrack[] }>(`/youtube/search?q=${encodeURIComponent(q)}`);

/** An <audio> src can't send headers, so the stream URL carries the token itself. */
export function getYouTubeAudioUrl(videoId: string): string {
  const token = getStoredToken();
  return `${API_BASE}/youtube/audio/${videoId}${token ? `?token=${token}` : ""}`;
}

export const getSoundboardSounds = (serverId: string) => get<SoundboardSound[]>(`/servers/${serverId}/soundboard`);

export const createSoundboardSound = (serverId: string, sound: {
  name: string;
  emoji?: string;
  audioAttachmentId: string;
  volume: number;
}) => post<SoundboardSound>(`/servers/${serverId}/soundboard`, sound);

export const updateSoundboardSound = (serverId: string, soundId: string, update: {
  name: string;
  emoji?: string;
  volume: number;
}) => patch<SoundboardSound>(`/servers/${serverId}/soundboard/${soundId}`, update);

export const deleteSoundboardSound = (serverId: string, soundId: string) =>
  del(`/servers/${serverId}/soundboard/${soundId}`);

export const favoriteSoundboardSound = (serverId: string, soundId: string) =>
  post(`/servers/${serverId}/soundboard/${soundId}/favorite`);

export const unfavoriteSoundboardSound = (serverId: string, soundId: string) =>
  del(`/servers/${serverId}/soundboard/${soundId}/favorite`);

// ── Pins, and jumping to a message ──

/** A channel's pinned messages, the latest pin first. */
export const getPins = (channelId: string) => get<Message[]>(`/channels/${channelId}/pins`);

/**
 * Every message before `cursor` (the oldest one held, or none: from the newest) back to the time
 * `backTo`, and a few before it, oldest first: at most 1000, the newest of them, so it always joins
 * on to what is held. `cursor` and `hasMore` work as for a page.
 */
export function getMessagesBackTo(channelId: string, cursor: string | null, backTo: string) {
  const params = new URLSearchParams({ back_to: backTo });
  if (cursor) params.set("cursor", cursor);
  return get<MessagesPage>(`/channels/${channelId}/messages?${params}`);
}
// Polls.

/** A poll as you may see it now: asked for when its time is up and the results haven't come. */
export const getPoll = (messageId: string) => get<Poll>(`/messages/${messageId}/poll`);

// Stickers: the server's set, changed by its admins.

export const getStickers = (serverId: string) => get<Sticker[]>(`/servers/${serverId}/stickers`);

export const createSticker = (serverId: string, sticker: { name: string; attachmentId: string }) =>
  post<Sticker>(`/servers/${serverId}/stickers`, sticker);

export const renameSticker = (serverId: string, stickerId: string, name: string) =>
  patch<Sticker>(`/servers/${serverId}/stickers/${stickerId}`, { name });

export const deleteSticker = (serverId: string, stickerId: string) => del(`/servers/${serverId}/stickers/${stickerId}`);

// GIFs: through the server's provider, which holds the key.

export const getGifStatus = () => get<GifStatus>("/gifs");

export const getTrendingGifs = (page = 1) => get<GifPage>(`/gifs/trending?page=${page}`);

export const searchGifs = (q: string, page = 1) => get<GifPage>(`/gifs/search?q=${encodeURIComponent(q)}&page=${page}`);

export const getGifFavorites = () => get<{ ids: string[]; gifs: Gif[] }>("/me/gif-favorites");

export const addGifFavorite = (id: string) => post("/me/gif-favorites", { id });

export const removeGifFavorite = (id: string) => del(`/me/gif-favorites/${encodeURIComponent(id)}`);

/** As a GIF is sent in a channel (never a DM): the provider hears of it, and its embed is ready. */
export const shareGif = (id: string, q: string) => post<{ url: string }>("/gifs/share", { id, q });

// Threads (src/stores/chat/threads.ts).

export const createThread = (channelId: string, messageId: string, name: string) =>
  post<Thread>(`/channels/${channelId}/threads`, { messageId, name });

/**
 * The server's active threads, or with `archived` a page of its archived ones; one channel's with
 * `channelId`, only those whose names hold `search` with it.
 */
export function getThreads(serverId: string, options: { channelId?: string; archived?: boolean; before?: string; search?: string } = {}) {
  const params = new URLSearchParams();
  if (options.channelId) params.set("channel_id", options.channelId);
  if (options.archived) params.set("archived", "true");
  if (options.before) params.set("before", options.before);
  if (options.search) params.set("q", options.search);
  const query = params.toString();
  return get<PaginatedResponse<Thread>>(`/servers/${serverId}/threads${query ? `?${query}` : ""}`);
}

/** A thread, whether you follow it, and the message it started from (null once deleted). */
export const getThread = (threadId: string) => get<Thread & { starterMessage: Message | null }>(`/threads/${threadId}`);

export const renameThread = (threadId: string, name: string) => patch<Thread>(`/threads/${threadId}`, { name });

export const deleteThread = (threadId: string) => del(`/threads/${threadId}`);

export const followThread = (threadId: string) => put(`/threads/${threadId}/follow`);

export const unfollowThread = (threadId: string) => del(`/threads/${threadId}/follow`);

// ── Moderation ──

/** An admin takes someone out of the server. */
export const removeMember = (serverId: string, userId: string) => del(`/servers/${serverId}/members/${userId}`);

/** A page of the server's audit log (admins only): `actions` narrows it to those, `actorId` to who acted. */
export function getAuditLog(serverId: string, { actions, actorId, cursor }: { actions?: readonly string[]; actorId?: string; cursor?: number } = {}) {
  const params = new URLSearchParams();
  if (actions?.length) params.set("action", actions.join(","));
  if (actorId) params.set("actor", actorId);
  if (cursor !== undefined) params.set("cursor", String(cursor));
  const query = params.toString();
  return get<AuditLogPage>(`/servers/${serverId}/audit-log${query ? `?${query}` : ""}`);
}
