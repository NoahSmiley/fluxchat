import type { ActivityInfo, Attachment, Channel, CustomEmoji, MemberWithUser, Message, PresenceStatus, ServerWithRole } from "@/types/shared.js";
import type { JumpTarget } from "./jump.js";

export interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

export type ReactionsByMessage = Record<string, ReactionGroup[]>;

interface SearchFilters {
  fromUserId?: string;
  fromUsername?: string;
  inChannelId?: string;
  inChannelName?: string;
  has?: string;
  mentionsUserId?: string;
  mentionsUsername?: string;
  before?: string;
  on?: string;
  after?: string;
}

export interface ChatState {
  servers: ServerWithRole[];
  channels: Channel[];
  messages: Message[];
  members: MemberWithUser[];
  /** Users with any non-offline status; always the key set of `userStatuses`. */
  onlineUsers: Set<string>;
  userStatuses: Record<string, PresenceStatus>;
  userActivities: Record<string, ActivityInfo>;
  activeServerId: string | null;
  activeChannelId: string | null;
  hasMoreMessages: boolean;
  messageCursor: string | null;
  /**
   * The open channel's first page: on its way, failed, or in (or a snapshot of it is on screen).
   * Until it is in, nothing says whether the channel has history.
   */
  messagesLoad: "loading" | "error" | "done";
  /** An older page is on its way. */
  loadingMessages: boolean;
  reactions: ReactionsByMessage;
  searchQuery: string;
  searchFilters: SearchFilters;
  searchResults: Message[] | null;
  pendingAttachments: Attachment[];
  /** Upload progress (0-100) keyed by file name. */
  uploadProgress: Record<string, number>;
  unreadChannels: Set<string>;
  /** Unread @mentions per channel. */
  mentionCounts: Record<string, number>;
  typingUsers: Record<string, Set<string>>;
  customEmojis: CustomEmoji[];
  /** Toasts for a room you run being knocked on, and for an invite to one; each goes after 15 s. */
  roomKnocks: { channelId: string; userId: string; username: string; timestamp: number }[];
  roomInvites: { channelId: string; channelName: string; inviterUsername: string; serverId: string; timestamp: number }[];

  loadServers: () => Promise<void>;
  selectServer: (serverId: string) => Promise<void>;
  selectChannel: (channelId: string) => Promise<void>;
  /** Asks again for the open channel's first page after it failed. */
  retryMessages: () => Promise<void>;
  /** Leaves the server view (used when switching to DMs); the view is restored by selectServer. */
  leaveServerView: () => void;
  loadMoreMessages: () => Promise<void>;
  /** Returns whether it went out: false while the gateway is down, so the composer keeps the draft. */
  sendMessage: (content: string) => boolean;
  editMessage: (messageId: string, newContent: string) => void;
  deleteMessage: (messageId: string) => void;
  /** Removes a message's link embeds for everyone (its author only). */
  suppressEmbeds: (messageId: string) => void;
  uploadFile: (file: File) => Promise<void>;
  removePendingAttachment: (id: string) => void;
  updateServer: (serverId: string, name: string) => Promise<void>;
  leaveServer: (serverId: string) => Promise<void>;
  addReaction: (messageId: string, emoji: string) => void;
  removeReaction: (messageId: string, emoji: string) => void;
  searchMessages: (query: string, filters?: SearchFilters) => Promise<void>;
  searchUserActivity: (userId: string, username: string) => Promise<void>;
  clearSearch: () => void;
  setMyStatus: (status: PresenceStatus) => void;
  fetchCustomEmojis: (serverId: string) => Promise<void>;
  markChannelRead: (channelId: string) => void;
  dismissKnock: (timestamp: number) => void;
  dismissRoomInvite: (timestamp: number) => void;

  // Jumping to a message (pins, search results, forwards; jump.ts)
  /** The message the list brings into view and flashes, once it is among `messages`; the list clears it. */
  jumpTarget: { channelId: string; messageId: string } | null;
  /** Opens its channel and loads the history back to it, keeping the list one unbroken run to the newest. */
  jumpToMessage: (target: JumpTarget) => Promise<void>;
}
