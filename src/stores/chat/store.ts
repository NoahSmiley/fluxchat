import { create } from "zustand";
import type { Message, MessagesPage, Reaction, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import type { ChatState, ReactionsByMessage } from "./types.js";
import { reuseIfSame, reuseMessages, reuseReactions } from "./reuse.js";
import { jumpToMessage } from "./jump.js";

const CLEARED_SEARCH = { searchQuery: "", searchFilters: {}, searchResults: null } satisfies Partial<ChatState>;

// Views are restored from these snapshots on navigation, so switching channels or
// returning from DMs renders immediately while fresh data loads in the background.
export const channelSnapshots = new Map<string, Pick<ChatState, "messages" | "reactions" | "hasMoreMessages" | "messageCursor">>();
export const serverSnapshots = new Map<string, Pick<ChatState, "channels" | "members" | "activeChannelId">>();

function snapshotChannel(channelId: string, { messages, reactions, hasMoreMessages, messageCursor, messagesLoad }: ChatState) {
  // A channel whose first page never came in has nothing to show: it loads again next time.
  if (messagesLoad !== "done") return;
  channelSnapshots.set(channelId, { messages, reactions, hasMoreMessages, messageCursor });
}

/** Applies `update` to every snapshotted channel's message list. */
export function updateSnapshotMessages(update: (messages: Message[]) => Message[]) {
  for (const snapshot of channelSnapshots.values()) snapshot.messages = update(snapshot.messages);
}

export function groupReactions(rows: Reaction[]): ReactionsByMessage {
  const grouped: ReactionsByMessage = {};
  for (const { messageId, emoji, userId } of rows) {
    const groups = (grouped[messageId] ??= []);
    const group = groups.find((g) => g.emoji === emoji);
    if (group) group.userIds.push(userId);
    else groups.push({ emoji, userIds: [userId] });
  }
  return grouped;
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
let firstPage: { channelId: string; page: Promise<MessagesPage> } | null = null;

/**
 * Shows the open channel's first page once it's in, with its reactions, which the page brings.
 * (From a server that sends none, they are asked for before the messages render, and shown when
 * they come.) `shown`: the channel's snapshot is on screen, and a failed refresh leaves it there;
 * otherwise the list says the page couldn't load.
 */
async function showFirstPage(channelId: string, pending: Promise<MessagesPage>, shown: boolean) {
  const { getState: get, setState: set } = useChatStore;
  try {
    const page = await pending;
    if (get().activeChannelId !== channelId) return;
    const brought = page.reactions ? groupReactions(page.reactions) : null;
    const reactionsPending = !brought && page.items.length > 0 ? api.getReactions(page.items.map((m) => m.id)) : null;
    reactionsPending?.catch(() => {});
    // Coming back to a channel its snapshot is on screen: messages that haven't changed keep
    // their objects, so their rows don't render again.
    set((s) => ({
      messages: reuseMessages(page.items, s.messages), hasMoreMessages: page.hasMore, messageCursor: page.cursor,
      loadingMessages: false, messagesLoad: "done",
      ...(brought && { reactions: reuseReactions(brought, s.reactions) }),
    }));
    snapshotChannel(channelId, get());
    if (!reactionsPending) return;

    const reactions = groupReactions(await reactionsPending);
    if (get().activeChannelId !== channelId) return;
    set((s) => ({ reactions: reuseReactions(reactions, s.reactions) }));
    snapshotChannel(channelId, get());
  } catch (e) {
    dbg("chat", `Failed to load channel ${channelId}`, e);
    if (get().activeChannelId !== channelId) return;
    set({ loadingMessages: false, ...(!shown && { messagesLoad: "error" as const }) });
  }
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
  messagesLoad: "loading",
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
  jumpTarget: null,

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
    const cachedId = cached?.activeChannelId ?? null;
    const cachedChannel = cachedId ? channelSnapshots.get(cachedId) : undefined;
    // The channel that was open had nothing to show (its first page failed, or hadn't come in):
    // it opens again below, loading, as soon as the channel list is in.
    const reopen = cachedId && !cachedChannel ? cachedId : null;
    set({
      activeServerId: serverId, ...CLEARED_SEARCH, ...cached,
      ...(reopen && { activeChannelId: null }),
      ...(cachedChannel && { ...cachedChannel, loadingMessages: false, messagesLoad: "done" }),
    });
    if (cachedId && cachedChannel) gateway.send({ type: "join_channel", channelId: cachedId });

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
    const [channels, members, customEmojis] = await Promise.all([
      channelList,
      api.getServerMembers(serverId),
      api.getCustomEmojis(serverId).catch(() => []),
    ]).catch((e) => {
      firstPage = null;
      throw e;
    });
    if (get().activeServerId !== serverId) {
      firstPage = null;
      return;
    }
    const firstText = cachedChannel ? undefined : channels.find((c) => c.type === "text");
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
    const open = reopen && channels.some((c) => c.id === reopen) ? reopen : firstText?.id;
    if (open) get().selectChannel(open);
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
    const snapshot = channelSnapshots.get(channelId);
    set({
      activeChannelId: channelId,
      messages: [],
      reactions: {},
      hasMoreMessages: false,
      messageCursor: null,
      ...snapshot,
      loadingMessages: false,
      // Its snapshot shows while the page refreshes it; without one, nothing does until the page is in.
      messagesLoad: snapshot || !pending ? "done" : "loading",
      ...CLEARED_SEARCH,
    });

    if (pending) await showFirstPage(channelId, pending, !!snapshot);
  },

  retryMessages: async () => {
    const { activeChannelId: channelId, messagesLoad } = get();
    if (!channelId || messagesLoad !== "error") return;
    set({ messagesLoad: "loading" });
    const pending = api.getMessages(channelId);
    pending.catch(() => {});
    await showFirstPage(channelId, pending, false);
  },

  leaveServerView: () => {
    firstPage = null;
    const state = get();
    const { activeServerId, activeChannelId, channels, members } = state;
    if (!activeServerId && !activeChannelId) return;
    if (activeChannelId) snapshotChannel(activeChannelId, state);
    if (activeServerId) serverSnapshots.set(activeServerId, { channels, members, activeChannelId });
    set({ activeServerId: null, activeChannelId: null, channels: [], messages: [], reactions: {}, ...CLEARED_SEARCH });
  },

  loadMoreMessages: async () => {
    const { activeChannelId: channelId, messageCursor, hasMoreMessages, loadingMessages } = get();
    if (!channelId || !hasMoreMessages || loadingMessages) return;

    set({ loadingMessages: true });
    try {
      const page = await api.getMessages(channelId, messageCursor ?? undefined);
      if (get().activeChannelId !== channelId) return;
      // An older page shows with its reactions, in one layout: reactions landing a moment after
      // would grow rows above what you are reading. The page brings them; from a server that
      // sends none they are asked for first (and if that fails, it shows without).
      const reactions = groupReactions(page.reactions ?? (page.items.length > 0
        ? await api.getReactions(page.items.map((m) => m.id)).catch(() => [])
        : []));
      if (get().activeChannelId !== channelId) return;
      // The messages already shown keep their reaction lists (and their rows don't render again).
      set((s) => ({
        messages: [...page.items, ...s.messages],
        ...(Object.keys(reactions).length > 0 && { reactions: { ...s.reactions, ...reactions } }),
        hasMoreMessages: page.hasMore,
        messageCursor: page.cursor,
        loadingMessages: false,
      }));
    } catch (e) {
      dbg("chat", "Failed to load older messages", e);
      set({ loadingMessages: false });
    }
  },

  sendMessage: (content) => {
    const { activeChannelId, pendingAttachments } = get();
    if (!activeChannelId || (!content.trim() && pendingAttachments.length === 0)) return false;

    const sent = gateway.send({
      type: "send_message",
      channelId: activeChannelId,
      // The server rejects empty content, so attachment-only messages carry a single space.
      content: content || " ",
      ...(pendingAttachments.length > 0 && { attachmentIds: pendingAttachments.map((a) => a.id) }),
    });
    // Not sent (the gateway is down): the draft and its attachments stay for another try.
    if (!sent) return false;
    if (pendingAttachments.length > 0) set({ pendingAttachments: [], uploadProgress: {} });
    return true;
  },

  // The editor only saves text that isn't blank.
  editMessage: (messageId, content) => gateway.send({ type: "edit_message", messageId, content }),
  deleteMessage: (messageId) => gateway.send({ type: "delete_message", messageId }),
  suppressEmbeds: (messageId) => gateway.send({ type: "suppress_embeds", messageId }),
  addReaction: (messageId, emoji) => gateway.send({ type: "add_reaction", messageId, emoji }),
  removeReaction: (messageId, emoji) => gateway.send({ type: "remove_reaction", messageId, emoji }),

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

  removePendingAttachment: (id) => set((s) => ({ pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id) })),

  updateServer: async (serverId, name) => {
    const updated = await api.updateServer(serverId, { name });
    set((s) => ({ servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, name: updated.name } : sv)) }));
  },

  /** Gone from the list, and closed if it was the open one. */
  leaveServer: async (serverId) => {
    await api.leaveServer(serverId);
    set((s) => ({
      servers: s.servers.filter((sv) => sv.id !== serverId),
      ...(s.activeServerId === serverId && { activeServerId: null, activeChannelId: null, channels: [], messages: [], members: [] }),
    }));
  },

  searchMessages: async (query, filters = {}) => {
    const { activeServerId } = get();
    // The display names (fromUsername and the like) are only ever set with their ids.
    if (!activeServerId || (!query.trim() && !Object.values(filters).some(Boolean))) return;

    set({ searchQuery: query, searchFilters: filters });
    const { fromUserId: senderId, inChannelId: channelId, has, mentionsUsername, before, on, after } = filters;
    try {
      const result = await api.searchServerMessages(activeServerId, { q: query.trim() || undefined, senderId, channelId, has, mentionsUsername, before, on, after });
      set({ searchResults: result.items });
    } catch (e) {
      dbg("chat", "Search failed", e);
      set({ searchResults: [] });
    }
  },

  searchUserActivity: async (userId, username) => {
    const { activeServerId } = get();
    if (!activeServerId) return;

    // The name is searched for as text too (the mentions), so results mark it.
    set({ searchQuery: username, searchFilters: { fromUserId: userId, fromUsername: username } });
    try {
      // Full-text search indexes "@name" as "name", so the text query also finds mentions.
      const [sent, mentioning] = await Promise.all([
        api.searchServerMessages(activeServerId, { senderId: userId }),
        api.searchServerMessages(activeServerId, { q: username }),
      ]);
      // Newest first, without duplicates.
      const byId = new Map([...sent.items, ...mentioning.items].map((m) => [m.id, m]));
      set({ searchResults: [...byId.values()].sort((x, y) => y.createdAt.localeCompare(x.createdAt)) });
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

  dismissKnock: (timestamp) => set((s) => ({ roomKnocks: s.roomKnocks.filter((k) => k.timestamp !== timestamp) })),
  dismissRoomInvite: (timestamp) => set((s) => ({ roomInvites: s.roomInvites.filter((i) => i.timestamp !== timestamp) })),

  jumpToMessage: (target) => jumpToMessage(target),
}));
