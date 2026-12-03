import type { Attachment, DMMessage, Embed, Message } from "./message.js";
import type { Channel, VoiceParticipant } from "./channel.js";
import type { MemberRole, RingStyle } from "./server.js";
import type { ActivityInfo, PresenceStatus, QueueItem } from "./user.js";

export type {
  Server,
  ServerWithRole,
  RingStyle,
  MemberWithUser,
  MemberRole,
  UpdateServerRequest,
  SoundboardSound,
  CustomEmoji,
  EmojiFavorites,
} from "./server.js";

export type {
  Channel,
  ChannelType,
  VoiceParticipant,
  CreateChannelRequest,
  ReorderItem,
  UpdateChannelRequest,
} from "./channel.js";

export type {
  Attachment,
  Embed,
  EmbedField,
  EmbedMedia,
  EmbedPlayer,
  Message,
  Reaction,
  DMChannel,
  DMMessage,
  PaginatedResponse,
} from "./message.js";

export type {
  ActivityInfo,
  PresenceStatus,
  SessionUser,
  UserProfile,
  ProfileUpdate,
  SpotifyAccount,
  ListeningSession,
  QueueItem,
  SpotifyTrack,
  YouTubeTrack,
} from "./user.js";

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
  | { type: "send_message"; channelId: string; content: string; attachmentIds?: string[] }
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
  | { type: "send_dm"; dmChannelId: string; ciphertext: string; mlsEpoch: number }
  | { type: "join_dm"; dmChannelId: string }
  | { type: "leave_dm"; dmChannelId: string }
  | { type: "update_activity"; activity: ActivityInfo | null }
  | { type: "spotify_playback_control"; sessionId: string; action: string; trackUri?: string; positionMs?: number; source?: string }
  | { type: "update_status"; status: string }
  | { type: "play_sound"; channelId: string; soundId: string }
  | { type: "room_knock"; channelId: string }
  | { type: "ping" };

export type WSServerEvent =
  | E2EEServerEvent
  | { type: "message"; message: Message; attachments?: Attachment[] }
  | { type: "typing"; channelId: string; userId: string; active: boolean }
  | { type: "presence"; userId: string; status: PresenceStatus }
  | { type: "member_joined"; serverId: string; userId: string; username: string; image: string | null; role: MemberRole; ringStyle: RingStyle; ringSpin: boolean; ringPatternSeed?: number | null; bannerCss?: string | null; bannerPatternSeed?: number | null }
  | { type: "member_left"; serverId: string; userId: string }
  | { type: "server_updated"; serverId: string; name: string }
  | { type: "server_deleted"; serverId: string }
  | { type: "member_role_updated"; serverId: string; userId: string; role: MemberRole }
  | { type: "channel_update"; channelId: string; name?: string; bitrate: number | null }
  | { type: "profile_update"; userId: string; username?: string; image?: string | null; ringStyle?: RingStyle; ringSpin?: boolean; ringPatternSeed?: number | null; bannerCss?: string | null; bannerPatternSeed?: number | null }
  | { type: "voice_state"; channelId: string; participants: VoiceParticipant[] }
  | { type: "reaction_add"; messageId: string; userId: string; emoji: string }
  | { type: "reaction_remove"; messageId: string; userId: string; emoji: string }
  | { type: "message_edit"; messageId: string; content: string; editedAt: string }
  | { type: "message_delete"; messageId: string; channelId: string }
  /** A message's embeds are ready, replaced after an edit, or removed by its author. */
  | { type: "message_embeds"; messageId: string; channelId: string; embeds: Embed[]; suppressEmbeds?: boolean }
  | { type: "dm_message"; message: DMMessage }
  | { type: "activity_update"; userId: string; activity: ActivityInfo | null }
  | { type: "spotify_queue_update"; sessionId: string; voiceChannelId: string; queueItem: QueueItem }
  | { type: "spotify_queue_remove"; sessionId: string; voiceChannelId: string; itemId: string }
  | { type: "spotify_playback_sync"; sessionId: string; voiceChannelId: string; action: string; trackUri?: string; positionMs?: number; source?: string; trackName?: string; trackArtist?: string; trackImageUrl?: string; trackDurationMs?: number }
  | { type: "spotify_session_ended"; sessionId: string; voiceChannelId: string }
  | { type: "soundboard_play"; channelId: string; soundId: string; audioAttachmentId: string; audioFilename: string; volume: number; username: string }
  | { type: "room_created"; channel: Channel }
  | { type: "room_deleted"; channelId: string; serverId: string }
  | { type: "room_lock_toggled"; channelId: string; serverId: string; isLocked: boolean }
  | { type: "room_creator_changed"; channelId: string; serverId: string; creatorId: string; creatorUsername: string }
  | { type: "room_knock"; channelId: string; userId: string; username: string }
  | { type: "room_knock_accepted"; channelId: string }
  | { type: "room_invite"; channelId: string; channelName: string; inviterUsername: string; serverId: string }
  | { type: "room_force_move"; targetChannelId: string; targetChannelName: string }
  | { type: "voice_join_leave"; channelId: string; userId: string; username: string; action: "join" | "leave"; soundUrl?: string }
  | { type: "error"; message: string };

export type WSServerEventOf<T extends WSServerEvent["type"]> = Extract<WSServerEvent, { type: T }>;
