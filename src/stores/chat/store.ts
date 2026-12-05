import { create } from "zustand";
import type { Channel, CustomEmoji, MemberWithUser, Message, PaginatedResponse, Reaction, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import type { ChatState, ReactionsByMessage } from "./types.js";
import { channelSnapshots, serverSnapshots, snapshotChannel, snapshotServer } from "./snapshots.js";
import { reuseIfSame, reuseMessages, reuseReactions } from "./reuse.js";

const CLEARED_SEARCH = { searchQuery: "", searchFilters: {}, searchResults: null } satisfies Partial<ChatState>;

function groupReactions(rows: Reaction[]): ReactionsByMessage {
  const grouped: ReactionsByMessage = {};
  for (const { messageId, emoji, userId } of rows) {
    const groups = (grouped[messageId] ??= []);
    const group = groups.find((g) => g.emoji === emoji);
    if (group) group.userIds.push(userId);
    else groups.push({ emoji, userIds: [userId] });
  }
  return grouped;
}

/** Newest first, without duplicates. */
function mergeSearchResults(a: Message[], b: Message[]): Message[] {
  const byId = new Map([...a, ...b].map((m) => [m.id, m]));
  return [...byId.values()].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
}

let serversAtStart: { token: string; servers: Promise<ServerWithRole[] | null> } | null = null;

/**
 * Asks for the server list as the app starts (src/main.tsx), alongside the session check
 * (src/stores/auth.ts) rather than after it and the first render. The first loadServers takes it
 * if it was asked for with the token still in use; a failure (no session) leaves it to loadServers.
 */
export function prefetchServers() {
  const token = api.getStoredToken();
  if (token) serversAtStart = { token, servers: api.getServers().catch(() => null) };
}

/** A channel's first page already on its way (selectServer asks before rendering the channel list). */
let firstPage: { channelId: string; page: Promise<PaginatedResponse<Message>> } | null = null;

/** A server gone from the list (left), and closed if it was the open one. */
export function withoutServer(s: ChatState, serverId: string): Partial<ChatState> {
  return {
    servers: s.servers.filter((sv) => sv.id !== serverId),
    ...(s.activeServerId === serverId && { activeServerId: null, activeChannelId: null, channels: [], messages: [], members: [] }),
  };
}

export const useChatStore = create<ChatState>((set, get) => ({
  servers: [],
  channels: [],
  messages: [],
  members: [],
  onlineUsers: new Set(),
  userStatuses: {},
  userActivities: {},
  activeServerId: null,
  activeChannelId: null,
  hasMoreMessages: false,
  messageCursor: null,
  loadingMessages: false,
  reactions: {},
  ...CLEARED_SEARCH,
  pendingAttachments: [],
  uploadProgress: {},
  unreadChannels: new Set(),
  mentionCounts: {},
  typingUsers: {},
  customEmojis: [],
  roomKnocks: [],
  roomInvites: [],

  loadServers: async () => {
    const early = serversAtStart;
    serversAtStart = null;
    try {
      const servers = early && early.token === api.getStoredToken() ? await early.servers : null;
      set({ servers: servers ?? await api.getServers() });
    } catch (e) {
      dbg("chat", "Failed to load servers", e);
    }
  },

  selectServer: async (serverId) => {
    const current = get();
    if (current.activeServerId === serverId) return;
    if (current.activeChannelId) snapshotChannel(current.activeChannelId, current);

    const cached = serverSnapshots.get(serverId);
    const cachedChannel = cached?.activeChannelId ? channelSnapshots.get(cached.activeChannelId) : undefined;
    set({
      activeServerId: serverId,
      ...CLEARED_SEARCH,
      ...(cached && { channels: cached.channels, members: cached.members, activeChannelId: cached.activeChannelId }),
      ...(cachedChannel && {
        messages: cachedChannel.messages,
        reactions: cachedChannel.reactions,
        hasMoreMessages: cachedChannel.hasMore,
        messageCursor: cachedChannel.cursor,
        loadingMessages: false,
      }),
    });
    if (cached?.activeChannelId) gateway.send({ type: "join_channel", channelId: cached.activeChannelId });

    const channelList = api.getChannels(serverId);
    // The first channel opens as soon as the channel list is in: its page is asked for then, not
    // after the members and custom emoji (much larger, and slower) or the rendering below.
    if (!cached?.activeChannelId) {
      channelList.then((list) => {
        const first = list.find((c) => c.type === "text");
        if (!first || get().activeServerId !== serverId) return;
        gateway.send({ type: "join_channel", channelId: first.id });
        const page = api.getMessages(first.id);
        page.catch(() => {});
        firstPage = { channelId: first.id, page };
      }, () => {});
    }
    let lists: [Channel[], MemberWithUser[], CustomEmoji[]];
    try {
      lists = await Promise.all([
        channelList,
        api.getServerMembers(serverId),
        api.getCustomEmojis(serverId).catch(() => []),
      ]);
    } catch (e) {
      firstPage = null;
      throw e;
    }
    const [channels, members, customEmojis] = lists;
    if (get().activeServerId !== serverId) {
      firstPage = null;
      return;
    }
    const firstText = cached?.activeChannelId ? undefined : channels.find((c) => c.type === "text");
    // Back from the DMs the snapshot is on screen: unchanged lists keep their objects.
    set((s) => ({
      channels: reuseIfSame(channels, s.channels),
      members: reuseIfSame(members, s.members),
      customEmojis: reuseIfSame(customEmojis, s.customEmojis),
    }));

    // Subscribe to every text channel, not just the open one, so unread badges stay live.
    for (const channel of channels) {
      if (channel.type === "text") gateway.send({ type: "join_channel", channelId: channel.id });
    }
    if (firstText) get().selectChannel(firstText.id);
  },

  selectChannel: async (channelId) => {
    const current = get();
    if (current.activeChannelId === channelId) return;
    const early = firstPage?.channelId === channelId ? firstPage.page : null;
    firstPage = null;
    if (current.activeChannelId) snapshotChannel(current.activeChannelId, current);

    // Subscribed first, then the page is asked for, both before the view switches over (which
    // renders): nothing sent in between is missed.
    gateway.send({ type: "join_channel", channelId });
    const pending = current.channels.find((c) => c.id === channelId)?.type === "text"
      ? (early ?? api.getMessages(channelId))
      : null;
    pending?.catch(() => {});

    get().markChannelRead(channelId);
    const cached = channelSnapshots.get(channelId);
    set({
      activeChannelId: channelId,
      messages: cached?.messages ?? [],
      reactions: cached?.reactions ?? {},
      hasMoreMessages: cached?.hasMore ?? false,
      messageCursor: cached?.cursor ?? null,
      loadingMessages: false,
      ...CLEARED_SEARCH,
    });

    if (!pending) return;
    try {
      const page = await pending;
      if (get().activeChannelId !== channelId) return;
      // Reactions are asked for before the messages render.
      const reactionsPending = page.items.length > 0 ? api.getReactions(page.items.map((m) => m.id)) : null;
      reactionsPending?.catch(() => {});
      // Coming back to a channel its snapshot is on screen: messages that haven't changed keep
      // their objects, so their rows don't render again.
      set((s) => ({ messages: reuseMessages(page.items, s.messages), hasMoreMessages: page.hasMore, messageCursor: page.cursor, loadingMessages: false }));
      snapshotChannel(channelId, get());
      if (!reactionsPending) return;

      const reactions = groupReactions(await reactionsPending);
      if (get().activeChannelId !== channelId) return;
      set((s) => ({ reactions: reuseReactions(reactions, s.reactions) }));
      snapshotChannel(channelId, get());
    } catch (e) {
      dbg("chat", `Failed to load channel ${channelId}`, e);
      set({ loadingMessages: false });
    }
  },

  leaveServerView: () => {
    firstPage = null;
    const state = get();
    if (!state.activeServerId && !state.activeChannelId) return;
    if (state.activeChannelId) snapshotChannel(state.activeChannelId, state);
    if (state.activeServerId) snapshotServer(state.activeServerId, state);
    set({
      activeServerId: null,
      activeChannelId: null,
      channels: [],
      messages: [],
      reactions: {},
      ...CLEARED_SEARCH,
    });
  },

  loadMoreMessages: async () => {
    const { activeChannelId: channelId, messageCursor, hasMoreMessages, loadingMessages } = get();
    if (!channelId || !hasMoreMessages || loadingMessages) return;

    set({ loadingMessages: true });
    try {
      const page = await api.getMessages(channelId, messageCursor ?? undefined);
      if (get().activeChannelId !== channelId) return;
      // As for the first page, the reactions are asked for before the messages render.
      const reactionsPending = page.items.length > 0 ? api.getReactions(page.items.map((m) => m.id)) : null;
      reactionsPending?.catch(() => {});
      set((s) => ({
        messages: [...page.items, ...s.messages],
        hasMoreMessages: page.hasMore,
        messageCursor: page.cursor,
        loadingMessages: false,
      }));
      if (!reactionsPending) return;

      const reactions = groupReactions(await reactionsPending);
      if (get().activeChannelId !== channelId || Object.keys(reactions).length === 0) return;
      // The messages already shown keep their reaction lists (and their rows don't render again).
      set((s) => ({ reactions: { ...s.reactions, ...reactions } }));
    } catch (e) {
      dbg("chat", "Failed to load older messages", e);
      set({ loadingMessages: false });
    }
  },

  sendMessage: (content) => {
    const { activeChannelId, pendingAttachments } = get();
    if (!activeChannelId || (!content.trim() && pendingAttachments.length === 0)) return;

    gateway.send({
      type: "send_message",
      channelId: activeChannelId,
      // The server rejects empty content, so attachment-only messages carry a single space.
      content: content || " ",
      ...(pendingAttachments.length > 0 && { attachmentIds: pendingAttachments.map((a) => a.id) }),
    });
    if (pendingAttachments.length > 0) set({ pendingAttachments: [], uploadProgress: {} });
  },

  editMessage: (messageId, newContent) => {
    if (!newContent.trim()) return;
    gateway.send({ type: "edit_message", messageId, content: newContent });
  },

  deleteMessage: (messageId) => {
    gateway.send({ type: "delete_message", messageId });
  },

  suppressEmbeds: (messageId) => {
    gateway.send({ type: "suppress_embeds", messageId });
  },

  uploadFile: async (file) => {
    const name = file.name;
    const setProgress = (pct: number) => set((s) => ({ uploadProgress: { ...s.uploadProgress, [name]: pct } }));
    setProgress(0);
    try {
      const attachment = await api.uploadFile(file, setProgress);
      set((s) => ({
        pendingAttachments: [...s.pendingAttachments, attachment],
        uploadProgress: { ...s.uploadProgress, [name]: 100 },
      }));
    } catch (e) {
      dbg("chat", `Upload of ${name} failed`, e);
      set((s) => {
        const { [name]: _, ...rest } = s.uploadProgress;
        return { uploadProgress: rest };
      });
    }
  },

  removePendingAttachment: (id) => {
    set((s) => ({ pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id) }));
  },

  updateServer: async (serverId, name) => {
    const updated = await api.updateServer(serverId, { name });
    set((s) => ({ servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, name: updated.name } : sv)) }));
  },

  leaveServer: async (serverId) => {
    await api.leaveServer(serverId);
    set((s) => withoutServer(s, serverId));
  },

  addReaction: (messageId, emoji) => {
    gateway.send({ type: "add_reaction", messageId, emoji });
  },

  removeReaction: (messageId, emoji) => {
    gateway.send({ type: "remove_reaction", messageId, emoji });
  },

  searchMessages: async (query, filters = {}) => {
    const { activeServerId } = get();
    if (!activeServerId) return;
    const hasFilters = !!(filters.fromUserId || filters.inChannelId || filters.has || filters.mentionsUserId
      || filters.before || filters.on || filters.after);
    if (!query.trim() && !hasFilters) return;

    set({ searchQuery: query, searchFilters: filters });
    try {
      const result = await api.searchServerMessages(activeServerId, {
        q: query.trim() || undefined,
        senderId: filters.fromUserId,
        channelId: filters.inChannelId,
        has: filters.has,
        mentionsUsername: filters.mentionsUsername,
        before: filters.before,
        on: filters.on,
        after: filters.after,
      });
      set({ searchResults: result.items });
    } catch (e) {
      dbg("chat", "Search failed", e);
      set({ searchResults: [] });
    }
  },

  searchUserActivity: async (userId, username) => {
    const { activeServerId } = get();
    if (!activeServerId) return;

    set({ searchQuery: "", searchFilters: { fromUserId: userId, fromUsername: username } });
    try {
      // Full-text search indexes "@name" as "name", so the text query also finds mentions.
      const [sent, mentioning] = await Promise.all([
        api.searchServerMessages(activeServerId, { senderId: userId }),
        api.searchServerMessages(activeServerId, { q: username }),
      ]);
      set({ searchResults: mergeSearchResults(sent.items, mentioning.items) });
    } catch (e) {
      dbg("chat", "User activity search failed", e);
      set({ searchResults: [] });
    }
  },

  clearSearch: () => set(CLEARED_SEARCH),

  setMyStatus: (status) => {
    gateway.send({ type: "update_status", status });
    // Our own presence echo can't be trusted: the server broadcasts "offline" for
    // invisible users to everyone, including us. Keep the auth user as the truth.
    const { user } = useAuthStore.getState();
    if (user) useAuthStore.setState({ user: { ...user, status } });
  },

  fetchCustomEmojis: async (serverId) => {
    const emojis = await api.getCustomEmojis(serverId);
    if (get().activeServerId === serverId) set({ customEmojis: emojis });
  },

  markChannelRead: (channelId) => {
    set((s) => {
      if (!s.unreadChannels.has(channelId) && !(channelId in s.mentionCounts)) return s;
      const unreadChannels = new Set(s.unreadChannels);
      unreadChannels.delete(channelId);
      const { [channelId]: _, ...mentionCounts } = s.mentionCounts;
      return { unreadChannels, mentionCounts };
    });
  },

  dismissKnock: (timestamp) => {
    set((s) => ({ roomKnocks: s.roomKnocks.filter((k) => k.timestamp !== timestamp) }));
  },

  dismissRoomInvite: (timestamp) => {
    set((s) => ({ roomInvites: s.roomInvites.filter((i) => i.timestamp !== timestamp) }));
  },
}));
