export interface Server {
  id: string;
  name: string;
  ownerId: string;
  createdAt: string;
  /** Old threads are cleaned up automatically (docs/ARCHITECTURE.md, "Threads"). Older servers send none. */
  threadCleanup?: boolean;
  /** The voice server calls go on by default, by id; null: the first. Older servers send none. */
  voiceServer?: string | null;
  /** The server rooms' music comes from by default, by id; null: the first. Older servers send none. */
  musicServer?: string | null;
  /** The server that sends the uploads people open, by id; null: the first. Older servers send none. */
  fileServer?: string | null;
}

export interface ServerWithRole extends Server {
  role: MemberRole;
}

export interface MemberWithUser {
  userId: string;
  serverId: string;
  role: MemberRole;
  joinedAt: string;
  username: string;
  /** Avatar and profile header: URLs of files the server keeps (src/lib/profileImages.ts). */
  image: string | null;
  bannerCss: string | null;
  /**
   * What this server calls them instead of their username (src/lib/names.ts); absent or null when
   * they have none. Servers before nicknames send none.
   */
  nickname?: string | null;
}

export type MemberRole = "owner" | "admin" | "member";

export interface UpdateServerRequest {
  name?: string;
  threadCleanup?: boolean;
  voiceServer?: string | null;
  musicServer?: string | null;
  fileServer?: string | null;
}

/** What the owner or an admin did to a server (the server's `crate::audit` says what each holds). */
export type AuditAction =
  | "member_role_update" | "member_nickname" | "member_remove" | "member_move" | "member_voice" | "member_password_code"
  | "invite_create" | "code_cancel"
  | "channel_create" | "channel_update" | "channel_delete" | "channel_reorder"
  | "message_delete" | "message_pin" | "message_unpin" | "poll_end"
  | "emoji_create" | "emoji_delete"
  | "sticker_create" | "sticker_update" | "sticker_delete"
  | "sound_create" | "sound_update" | "sound_delete"
  | "server_update";

/** A one-use code of a server's, as its admins see it: never its digits, which only making it shows. */
export interface AccountCode {
  id: string;
  /** An invite makes an account; a reset sets a new password for `username`. */
  kind: "invite" | "reset";
  /** What the admin wrote to tell an invite from the others. */
  note: string | null;
  username: string | null;
  /** The username of whoever made it. */
  createdBy: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
  /** Whether you may cancel it: admins can't cancel a password code they couldn't have made. */
  mayCancel: boolean;
}

/** A code just made, digits and all. */
export interface NewAccountCode {
  id: string;
  code: string;
  expiresAt: string;
}

export interface AuditActor {
  id: string;
  username: string;
  image: string | null;
}

export interface AuditEntry {
  id: number;
  action: AuditAction;
  /** member, invite, channel, voice_channel, category, room, thread, channels, message, emoji, sticker, sound, server. */
  targetType: string;
  targetId: string | null;
  /** The target's name when it was done (a message's: its author's). */
  targetName: string | null;
  /** Old and new values (`{ from, to }`) and the like, by action. */
  details: Record<string, unknown>;
  createdAt: string;
  actor: AuditActor;
}

/** A page of a server's audit log, newest first. */
export interface AuditLogPage {
  items: AuditEntry[];
  /** The last entry's id: pass it back for the next, older page. */
  cursor: number | null;
  hasMore: boolean;
  /** Everyone who appears in the log. */
  actors: AuditActor[];
  retentionDays: number;
}

export interface SoundboardSound {
  id: string;
  serverId: string;
  name: string;
  emoji: string | null;
  audioAttachmentId: string;
  audioFilename: string;
  volume: number;
  createdBy: string;
  creatorUsername: string;
  createdAt: string;
  favorited: boolean;
}

export interface CustomEmoji {
  id: string;
  serverId: string;
  name: string;
  attachmentId: string;
  filename: string;
  uploaderId: string;
  uploaderUsername: string;
  uploaderImage: string | null;
  createdAt: string;
}

/**
 * One of the server's stickers (crates/server/src/routes/stickers.rs): an image upload, PNG (APNG
 * too), GIF or WebP by its bytes, at most 1024 pixels on a side. A message that is exactly
 * `<sticker:ID>` (after a reply quote) shows it.
 */
export interface Sticker {
  id: string;
  serverId: string;
  name: string;
  attachmentId: string;
  filename: string;
  contentType: string;
  width: number;
  height: number;
  uploaderId: string;
  uploaderUsername: string;
  uploaderImage: string | null;
  createdAt: string;
}

/** One of a GIF's files, by the server's media proxy (`/api/embed-media/{id}`): never the provider's address. */
export interface GifMedia {
  id: string;
  width: number;
  height: number;
  contentType: string;
}

/** A GIF from the server's provider (crates/server/src/gifs). */
export interface Gif {
  /** The provider's id for it. */
  id: string;
  title: string;
  /** Its page on the provider's site: what a message that sends it says. */
  url: string;
  /** The picker's animation. */
  preview: GifMedia;
  /** The message's: an MP4 played as a looping, muted video. */
  full: GifMedia;
}

/** Whether GIFs are on; for admins, whether the server needs a key. */
export interface GifStatus {
  enabled: boolean;
  /** The provider's name ("KLIPY"), which the search field names. */
  provider?: string;
  /** Where its share links start, to tell a GIF's link in a DM. */
  shareUrl?: string;
  keyMissing?: boolean;
}

export interface GifPage {
  gifs: Gif[];
  /** The page to ask for next, if there is one. */
  next: number | null;
}

export interface EmojiFavorites {
  /** Native Unicode emoji. */
  standard: string[];
  customIds: string[];
}

export interface Channel {
  id: string;
  serverId: string;
  name: string;
  type: ChannelType;
  bitrate: number | null;
  parentId: string | null;
  position: number;
  isRoom: boolean;
  creatorId: string | null;
  isLocked: boolean;
  createdAt: string;
  /** The voice server admins chose for its calls, by id; null: the default. Older servers send none. */
  voiceServer?: string | null;
  /** The server admins chose for its music, by id; null: the default. Older servers send none. */
  musicServer?: string | null;
}

export type ChannelType = "text" | "voice" | "category";

/**
 * A thread: a conversation started from a text channel's message, kept as a channel of its own,
 * so its id is that channel's (its messages, typing and subscription go by it). Channels only.
 */
export interface Thread {
  id: string;
  serverId: string;
  parentChannelId: string;
  name: string;
  /** The message it started from; null once that message is deleted. */
  starterMessageId: string | null;
  creatorId: string;
  createdAt: string;
  lastMessageAt: string;
  /** Its messages, not counting the one it started from. */
  messageCount: number;
  /** Quiet past its time (cleaned up): out of the lists of active threads until the next message. */
  archived: boolean;
  archivedAt: string | null;
  /** The last three people who wrote in it (fewer if fewer did), the most recent first. Older servers send none. */
  recentSenderIds?: string[];
  /** Whether you follow it: in answers to you, never in gateway events. */
  following?: boolean;
}

export interface VoiceParticipant {
  userId: string;
  username: string;
  /** A moderator muted them in this server (they can't be heard until it's lifted). */
  serverMuted?: boolean;
  /** A moderator deafened them (they hear nobody, and are muted too). */
  serverDeafened?: boolean;
}

export interface CreateChannelRequest {
  name: string;
  type: ChannelType;
  bitrate?: number;
  parentId?: string;
  isRoom?: boolean;
}

export interface ReorderItem {
  id: string;
  parentId: string | null;
  position: number;
}

export interface UpdateChannelRequest {
  name?: string;
  bitrate?: number | null;
  isLocked?: boolean;
  /** Admins only, both; null: the community's default. */
  voiceServer?: string | null;
  musicServer?: string | null;
}

export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** An image's pixel size as shown (EXIF orientation applied), when the server could read it. */
  width?: number;
  height?: number;
}

/**
 * What a link shows (the server's `embeds::model`). Text is plain text; media are served by the
 * server's media proxy (`/api/embed-media/{id}`) with their pixel size.
 */
type EmbedKind = "link" | "article" | "image" | "video" | "gifv" | "rich";

export interface EmbedMedia {
  /** The proxy's id for it. */
  id: string;
  /** Where it came from, for "Open original". */
  url: string;
  width?: number;
  height?: number;
  contentType?: string;
  /** A video's still frame. */
  poster?: EmbedMedia;
}

export interface EmbedPlayer {
  kind: "youtube" | "vimeo" | "spotify" | "soundcloud";
  /** The iframe's address on the provider's embed host. */
  src: string;
  width: number;
  height: number;
}

export interface EmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface Embed {
  /** The link as posted. */
  url: string;
  kind: EmbedKind;
  provider?: { name: string; url?: string; icon?: EmbedMedia };
  author?: { name: string; url?: string; icon?: EmbedMedia };
  title?: string;
  /** Where the title links, when not `url`. */
  titleUrl?: string;
  description?: string;
  /** `#rrggbb`, for the card's edge. */
  color?: string;
  /** Small, beside the text. */
  thumbnail?: EmbedMedia;
  /** Large, under the text; several make a grid. */
  images?: EmbedMedia[];
  video?: EmbedMedia;
  player?: EmbedPlayer;
  fields?: EmbedField[];
  footer?: { text: string; icon?: EmbedMedia };
  /** RFC 3339. */
  timestamp?: string;
}

/** One answer's votes. */
interface PollTally {
  count: number;
  /** Who chose it, in the order they voted. */
  voterIds: string[];
}

/**
 * A poll as you may see it (the server's `polls`): each answer's votes only once you have voted, or
 * once it has ended; how many have voted always.
 */
export interface Poll {
  question: string;
  answers: string[];
  multi: boolean;
  endsAt: string;
  ended: boolean;
  voterCount: number;
  /** In the answers' order. */
  results?: PollTally[];
}

/** A poll as its author posts it, with `send_message` (channels only). */
export interface NewPoll {
  question: string;
  answers: string[];
  multi: boolean;
  /** 1, 4, 8, 24, 72 or 168. */
  durationHours: number;
}

export interface Message {
  id: string;
  channelId: string;
  senderId: string;
  content: string;
  createdAt: string;
  editedAt?: string;
  attachments?: Attachment[];
  /** Its links' embeds, once the server has unfurled them; absent until then. */
  embeds?: Embed[];
  /** The author removed the embeds. */
  suppressEmbeds?: boolean;
  /** When an admin pinned it, and who; absent while it isn't pinned. */
  pinnedAt?: string;
  pinnedBy?: string;
  /** A forward's copy of the original, which it shows; `content` then holds that text with the mentions defused. */
  forward?: ForwardedMessage;
  /** The message is a poll, and `content` its question. */
  poll?: Poll;
  /** The thread it started (history pages, kept current from the gateway). */
  thread?: Thread;
}

/**
 * What a forward holds of the message it forwards, as it was (Discord's message snapshot): its text,
 * files and embeds, and where it came from. A forward of a forward holds the first original.
 */
export interface ForwardedMessage {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  createdAt: string;
  editedAt?: string;
  /** The forward's own copies of the files, which outlive the original. */
  attachments?: Attachment[];
  embeds?: Embed[];
  /**
   * Its original was a direct message, which the server can't read: this is what the forwarder's
   * app said it was, by name (`messageId` and `channelId` are then the DM's). Shown as their word.
   */
  told?: { authorName: string; place?: string };
}

export interface Reaction {
  id: string;
  messageId: string;
  userId: string;
  emoji: string;
  createdAt: string;
}

export interface DMChannel {
  id: string;
  otherUser: { id: string; username: string; image: string | null };
  createdAt: string;
}

/** `ciphertext` is base64 of a 12-byte AES-GCM IV plus the sealed text (DMs from before E2EE hold base64 plaintext). */
export interface DMMessage {
  id: string;
  dmChannelId: string;
  senderId: string;
  ciphertext: string;
  mlsEpoch: number;
  createdAt: string;
  /** The server's word that an old app (0.6) sent it after the account set up its DM keys: nobody can read it. */
  fromOldApp?: boolean;
}

export interface PaginatedResponse<T> {
  items: T[];
  cursor: string | null;
  hasMore: boolean;
}

/** A page of a channel's messages with their reactions, so both show at once (older servers sent none). */
export interface MessagesPage extends PaginatedResponse<Message> {
  reactions?: Reaction[];
}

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

/** What a track's audio is: `codec` as Jellyfin's probe names it (`flac`, `mp3`, ...). */
export interface AudioQuality {
  codec?: string;
  lossless: boolean;
  bitDepth?: number;
  sampleRate?: number;
  channels?: number;
  /** Bits per second. */
  bitrate?: number;
}

/** A track in a room's music (crates/server/src/music/room.rs). */
export interface MusicEntry {
  id: string;
  source: "library" | "youtube";
  /** The library item id, or the YouTube video id. */
  sourceId: string;
  title: string;
  artist: string;
  album?: string;
  durationMs: number;
  quality?: AudioQuality;
  addedBy: string;
  addedByName: string;
  /** The cover: a library image on the Flux server whose library it is, or the video's thumbnail. */
  art?: string;
  /**
   * Volume matching's gain for the track, in dB, and its album's for album order, as the server
   * measured it: to -14 LUFS, turned up no further than a true peak of -1 dBTP and never so it
   * clips (`RoomMusic.peakSafeGains`).
   */
  gain?: number;
  albumGain?: number;
  albumId?: string;
}

/** The track playing: position 0 plays at server time `startedAt`; `pausedAt` while paused. */
export interface MusicCurrent {
  entry: MusicEntry;
  startedAt: number | null;
  pausedAt: number | null;
  /** Waiting for its audio: a YouTube fetch, or the library track's Opus copy. */
  loading: boolean;
  /**
   * Who started it: played it now, added it to a quiet room, or skipped to it. Absent when it came
   * up in turn, and from older servers.
   */
  startedBy?: MusicBy;
  /** Its last pause or resume; `by` is absent when Flux paused it (nobody left to hear it). */
  toggled?: { paused: boolean; by?: MusicBy };
}

/** Someone who did something to a room's music. */
export interface MusicBy {
  userId: string;
  username: string;
}

/** A voice room's music as the server sends it. */
export interface RoomMusic {
  current: MusicCurrent | null;
  queue: MusicEntry[];
  notice?: { text: string; at: number };
  serverTime: number;
  /** The server its searches go to, by id, when there are several. */
  server?: string;
  /** Admins can ask for a missing album (athion-books is set up). */
  requests: boolean;
  /** The server has a library at all. */
  library: boolean;
  /** A screen share is live: lossless listeners get Opus meanwhile. */
  share: boolean;
  /**
   * The gains are volume matching's, safe to turn a track up by. Older servers sent gains to -18
   * LUFS with no peak known: those only ever turn a track down.
   */
  peakSafeGains?: boolean;
}

export interface LibraryTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  art?: string;
  quality: AudioQuality;
}

export interface YouTubeVideo {
  id: string;
  title: string;
  channel: string;
  durationMs?: number;
  thumbnail: string;
}

/** A stream the server granted (crates/server/src/routes/music.rs, `Delivered`). */
export interface StreamGrant {
  url: string;
  /** What the server gives: Opus 256 (everyone's) or lossless (chosen, while the upload allows). */
  quality: "opus" | "lossless";
  /** What the stream is: `opus`, `flac`, or a lossy original's codec (`mp3`, `aac`). */
  codec: string;
  lossless: boolean;
  bitrate: number;
  /** Why it is Opus when lossless was asked for. */
  reason?: "budget" | "share";
}

// End-to-end encrypted calls (docs/E2EE.md). Binary values are standard base64; `epoch` is
// the MLS epoch. Only a current voice participant of `channelId` may send these.

/** Client to server. On `e2ee_commit`, `epoch` is the epoch the commit was made in. */
export type E2EEClientEvent =
  | { type: "e2ee_key_package"; channelId: string; keyPackage: string }
  | { type: "e2ee_commit"; channelId: string; epoch: number; commit: string; welcome?: string }
  | { type: "e2ee_ready"; channelId: string; epoch: number }
  | { type: "e2ee_reset"; channelId: string; keyPackage: string };

/** Server to client. On `e2ee_commit` and `e2ee_welcome`, `epoch` is the new epoch. */
export type E2EEServerEvent =
  | { type: "e2ee_create"; channelId: string }
  | { type: "e2ee_proposals"; channelId: string; epoch: number; add: { userId: string; keyPackage: string }[]; remove: string[] }
  | { type: "e2ee_commit"; channelId: string; epoch: number; commit: string }
  | { type: "e2ee_welcome"; channelId: string; epoch: number; welcome: string }
  | { type: "e2ee_execute"; channelId: string; epoch: number };

export type WSClientEvent =
  | E2EEClientEvent
  /** With a poll, `content` is its question. */
  | { type: "send_message"; channelId: string; content: string; attachmentIds?: string[]; poll?: NewPoll }
  | { type: "typing_start"; channelId: string }
  | { type: "typing_stop"; channelId: string }
  | { type: "join_channel"; channelId: string }
  | { type: "leave_channel"; channelId: string }
  /** `e2ee: 1` on a join says this client speaks docs/E2EE.md; the server refuses joins without it. */
  | { type: "voice_state_update"; channelId: string; action: "join" | "leave"; e2ee?: 1 }
  | { type: "add_reaction"; messageId: string; emoji: string }
  | { type: "remove_reaction"; messageId: string; emoji: string }
  | { type: "edit_message"; messageId: string; content: string }
  | { type: "delete_message"; messageId: string }
  /** The author removes a message's embeds, for everyone. */
  | { type: "suppress_embeds"; messageId: string }
  | { type: "send_dm"; dmChannelId: string; ciphertext: string; mlsEpoch: number; id?: string }
  | { type: "join_dm"; dmChannelId: string }
  | { type: "leave_dm"; dmChannelId: string }
  | { type: "update_activity"; activity: ActivityInfo | null }
  | { type: "update_status"; status: string }
  | { type: "play_sound"; channelId: string; soundId: string }
  | { type: "room_knock"; channelId: string }
  /** Read up to this message (docs/ARCHITECTURE.md, "Read state"); it never moves the read point back. */
  | { type: "ack"; channelId: string; messageId: string }
  | { type: "ping" }
  // Pins (admins)
  | { type: "pin_message"; messageId: string }
  | { type: "unpin_message"; messageId: string }
  // Forwarding: a channel message into a text channel of the same server, or a direct message with
  // what this app read of it (the server can't).
  | {
    type: "forward_message"; messageId: string; channelId: string;
    snapshot?: { authorName: string; place?: string; content: string; createdAt: string };
  }
  // Polls: `answers` index the poll's answers and replace your earlier vote; none takes it back.
  | { type: "poll_vote"; messageId: string; answers: number[] }
  | { type: "poll_end"; messageId: string };

export type WSServerEvent =
  | E2EEServerEvent
  | { type: "message"; message: Message; attachments?: Attachment[] }
  | { type: "typing"; channelId: string; userId: string; active: boolean }
  | { type: "presence"; userId: string; status: PresenceStatus }
  | { type: "member_joined"; serverId: string; userId: string; username: string; image: string | null; role: MemberRole }
  | { type: "member_left"; serverId: string; userId: string }
  | { type: "server_updated"; serverId: string; name: string; threadCleanup?: boolean; voiceServer?: string | null; musicServer?: string | null; fileServer?: string | null }
  | { type: "member_role_updated"; serverId: string; userId: string; role: MemberRole }
  /** Someone's nickname in a server was set, changed or cleared (null), by them or an admin. */
  | { type: "member_nickname_updated"; serverId: string; userId: string; nickname: string | null }
  | { type: "channel_update"; channelId: string; name?: string; bitrate: number | null; voiceServer?: string | null; musicServer?: string | null }
  /** The call in this channel moved to another voice server: whoever is in it connects again. */
  | { type: "voice_server_changed"; channelId: string }
  | { type: "profile_update"; userId: string; username?: string; image?: string | null }
  | { type: "voice_state"; channelId: string; participants: VoiceParticipant[] }
  | { type: "reaction_add"; messageId: string; userId: string; emoji: string }
  | { type: "reaction_remove"; messageId: string; userId: string; emoji: string }
  | { type: "message_edit"; messageId: string; content: string; editedAt: string }
  | { type: "message_delete"; messageId: string; channelId: string }
  /** A message's embeds are ready, replaced after an edit, or removed by its author. */
  | { type: "message_embeds"; messageId: string; channelId: string; embeds: Embed[]; suppressEmbeds?: boolean }
  | { type: "dm_message"; message: DMMessage }
  | { type: "activity_update"; userId: string; activity: ActivityInfo | null }
  | { type: "music_state"; channelId: string; state: RoomMusic }
  | { type: "soundboard_play"; channelId: string; soundId: string; audioAttachmentId: string; audioFilename: string; volume: number; username: string }
  | { type: "room_created"; channel: Channel }
  | { type: "room_deleted"; channelId: string; serverId: string }
  | { type: "room_lock_toggled"; channelId: string; serverId: string; isLocked: boolean }
  | { type: "room_creator_changed"; channelId: string; serverId: string; creatorId: string; creatorUsername: string }
  | { type: "room_knock"; channelId: string; userId: string; username: string }
  | { type: "room_knock_accepted"; channelId: string }
  /** `inviterId`: from servers since nicknames, so the toast can call them what the server does. */
  | { type: "room_invite"; channelId: string; channelName: string; inviterId?: string; inviterUsername: string; serverId: string }
  | { type: "room_force_move"; targetChannelId: string; targetChannelName: string }
  | { type: "voice_join_leave"; channelId: string; userId: string; username: string; action: "join" | "leave"; soundUrl?: string }
  // DM keys (docs/E2EE.md, "Direct messages").
  | { type: "dm_key_changed"; userId: string }
  | { type: "dm_key_backup_changed"; version: number }
  | { type: "dm_key_share"; dmChannelId: string }
  /** Your read point in a channel moved, on this device or another. */
  | { type: "read_state"; channelId: string; lastReadAt: string; lastReadMessageId: string }
  /** You saved your notification settings on another device. */
  | { type: "notification_settings"; settings: NotificationSettings }
  /** What the connection asked for was refused: a refused send names its nonce (a DM, its id). */
  | { type: "error"; message: string; nonce?: string }
  /** Pins: a message was pinned, or unpinned (both null). */
  | { type: "message_pin"; messageId: string; channelId: string; pinnedAt: string | null; pinnedBy: string | null }
  // Polls. How many have voted, to everyone in the channel; `voted: false` comes only to your own
  // connections after you took your vote back.
  | { type: "poll_update"; messageId: string; channelId: string; voterCount: number; voted?: false }
  /** Each answer's votes: to voters after every vote, and to everyone when the poll ends. */
  | { type: "poll_results"; messageId: string; channelId: string; voterCount: number; results: PollTally[]; ended: boolean }
  // Stickers: the server's set changed; load it again.
  | { type: "stickers_changed"; serverId: string }
  // Threads (src/stores/chat/threads.ts).
  | { type: "thread_created"; thread: Thread }
  | { type: "thread_update"; thread: Thread }
  | { type: "thread_deleted"; threadId: string; parentChannelId: string; serverId: string; starterMessageId: string | null };

export type WSServerEventOf<T extends WSServerEvent["type"]> = Extract<WSServerEvent, { type: T }>;

/** How far you have read a text channel or DM, as the server keeps it (GET /api/me/read-states). */
export interface ReadState {
  channelId: string;
  /** Null while nothing has been read there since read state began. */
  lastReadAt: string | null;
  lastReadMessageId: string | null;
  /** A message from someone else after the read point. */
  unread: boolean;
  /** Of those, the ones that mention you (in a DM, all of them). */
  mentions: number;
}

/** Your notification settings as the server keeps them: src/stores/notifications.ts's persisted fields. */
export interface NotificationSettings {
  defaultChannelSetting: "all" | "only_mentions" | "none";
  channelSettings: Record<string, "all" | "only_mentions" | "none" | "default">;
  categorySettings: Record<string, "all" | "only_mentions" | "none">;
  mutedChannels: Record<string, number>;
  mutedCategories: Record<string, number>;
  mutedMentionChannels: Record<string, boolean>;
  mutedMentionCategories: Record<string, boolean>;
}
