import type { ReactNode } from "react";
import { create } from "zustand";
import type { Attachment, Message, MessagesPage, Thread, WSServerEventOf } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { isUserMentioned } from "@/lib/mention.js";
import { namesById } from "@/lib/names.js";
import { playMessageSound, shouldNotifyThread, showDesktopNotification } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useNotifStore } from "@/stores/notifications.js";
import { groupReactions, updateSnapshotMessages, useChatStore } from "./store.js";
import { withReaction } from "./reactions.js";
import type { ReactionsByMessage } from "./types.js";

/**
 * Threads (docs/ARCHITECTURE.md, "Threads"): the open server's threads, which you follow, and the
 * side panel, which shows one thread with its own messages, reactions, paging and uploads, apart
 * from the open channel's. A thread is a channel of its own, so its messages, edits, reactions and
 * typing arrive as any channel's do; events.ts hands those for threads to this file. Unread marks
 * go in the chat store with the channels' (`unreadChannels`, `mentionCounts`, by thread id).
 */

type Load = "loading" | "error" | "done";

/** The panel: an open thread, or one being started from a message (it exists once named or written in). */
type ThreadPanelState = { threadId: string } | { from: Message; name: string };

/**
 * What MessageList and MessageInput read for a thread in place of the open channel: the same
 * names as the chat store's, from this store.
 */
export interface ThreadConversation {
  /** The thread; null while it is being started. */
  activeChannelId: string | null;
  /** Its composer's draft key, when not the thread's id (one being started: newThreadDraftKey). */
  draftKey?: string;
  name: string;
  messages: Message[];
  reactions: ReactionsByMessage;
  hasMoreMessages: boolean;
  loadingMessages: boolean;
  messagesLoad: Load;
  pendingAttachments: Attachment[];
  uploadProgress: Record<string, number>;
  loadMoreMessages: () => Promise<void>;
  retryMessages: () => Promise<void>;
  sendMessage: (content: string) => Promise<boolean>;
  uploadFile: (file: File) => Promise<void>;
  removePendingAttachment: (id: string) => void;
  /** Above its first message, once nothing is older: the message it started from. */
  start?: ReactNode;
}

interface ArchivedList {
  channelId: string;
  /** What their names were searched for ("" for all of them). */
  search: string;
  items: Thread[];
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
}

interface ThreadState {
  /** The open server's threads the app knows: the active ones, and archived ones met since. */
  threads: Record<string, Thread>;
  /** The threads you follow. */
  following: Record<string, true>;
  panel: ThreadPanelState | null;
  /** Starting a thread failed: said in the panel until the next try. */
  startError: string | null;
  // The open thread's messages, apart from the channel's.
  messages: Message[];
  reactions: ReactionsByMessage;
  hasMoreMessages: boolean;
  messageCursor: string | null;
  messagesLoad: Load;
  loadingMessages: boolean;
  pendingAttachments: Attachment[];
  uploadProgress: Record<string, number>;
  /** The open thread's starter message as fetched with it; null once deleted, undefined until in. */
  starter: Message | null | undefined;
  /** One channel's archived threads, a page at a time, maybe searched by name (the header's threads list). */
  archived: ArchivedList | null;

  loadThreads: (serverId: string) => Promise<void>;
  /** Opens the thread beside its channel (opening the channel too) and marks it read. */
  openThread: (threadId: string) => Promise<void>;
  /** Opens the panel to start a thread from a channel message (or opens the one it has). */
  startThread: (message: Message) => void;
  setDraftName: (name: string) => void;
  /** Starts the thread the panel is for, with its name or the start of the message. */
  createThread: () => Promise<Thread | null>;
  closePanel: () => void;
  loadMoreMessages: () => Promise<void>;
  retryMessages: () => Promise<void>;
  /** Sends to the open thread, starting it first if it is new. False keeps the draft. */
  sendMessage: (content: string) => Promise<boolean>;
  uploadFile: (file: File) => Promise<void>;
  removePendingAttachment: (id: string) => void;
  setFollowing: (threadId: string, follow: boolean) => Promise<void>;
  renameThread: (threadId: string, name: string) => Promise<void>;
  deleteThread: (threadId: string) => Promise<void>;
  /**
   * The first page of a channel's archived threads, those whose names hold `search` with it, or
   * with `more` the next page of the list there is.
   */
  loadArchived: (channelId: string, options?: { more?: boolean; search?: string }) => Promise<void>;
}

/** The name a thread gets unless you give one: the first line of its message, past a reply's quote. */
export function defaultThreadName(message: Pick<Message, "content">): string {
  const line = message.content.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith(">")) ?? "";
  const flat = line.replace(/```[A-Za-z0-9_+-]*/g, "").replace(/\s+/g, " ").trim();
  return flat ? [...flat].slice(0, 100).join("").trimEnd() : "Thread";
}

export const openThreadId = (s: Pick<ThreadState, "panel">) => (s.panel && "threadId" in s.panel ? s.panel.threadId : null);

/** The draft key of the composer for a thread being started from `messageId` (it has no id yet). */
export const newThreadDraftKey = (messageId: string) => `new-thread:${messageId}`;

/** The channel's active threads, oldest first: they keep their places as messages come. */
export function activeThreadsOf(threads: Record<string, Thread>, channelId: string): Thread[] {
  return Object.values(threads)
    .filter((t) => t.parentChannelId === channelId && !t.archived)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** A thread as kept here: whether you follow it lives in `following`. */
function bare({ following: _following, ...thread }: Thread): Thread {
  return thread;
}

const CLEARED_VIEW = {
  messages: [], reactions: {}, hasMoreMessages: false, messageCursor: null, messagesLoad: "done", loadingMessages: false,
  starter: undefined, startError: null,
} satisfies Partial<ThreadState>;
const NO_UPLOADS = { pendingAttachments: [], uploadProgress: {} } satisfies Partial<ThreadState>;

/** The open thread's first page shows once it is in; its reactions come with it. */
async function showFirstPage(threadId: string, pending: Promise<MessagesPage>) {
  const { getState: get, setState: set } = useThreadStore;
  try {
    const page = await pending;
    if (openThreadId(get()) !== threadId) return;
    const reactions = groupReactions(page.reactions ?? []);
    set((s) => ({
      // Messages that arrived while the page was on its way stay, after it.
      messages: [...page.items, ...s.messages.filter((m) => !page.items.some((p) => p.id === m.id))],
      reactions: { ...reactions, ...s.reactions },
      hasMoreMessages: page.hasMore, messageCursor: page.cursor, messagesLoad: "done",
    }));
  } catch (e) {
    dbg("threads", `Failed to load thread ${threadId}`, e);
    if (openThreadId(get()) === threadId) set({ messagesLoad: "error" });
  }
}

/** Whether you follow it, and the message it started from, as the server says when it is opened. */
async function loadDetails(threadId: string) {
  const { getState: get, setState: set } = useThreadStore;
  try {
    const { starterMessage, ...thread } = await api.getThread(threadId);
    remember(thread);
    if (openThreadId(get()) === threadId) set({ starter: starterMessage });
  } catch (e) {
    dbg("threads", `Failed to read thread ${threadId}`, e);
    if (openThreadId(get()) === threadId && get().starter === undefined) set({ starter: null });
  }
}

/** Asks the server for a thread this app hasn't met (or whether you follow it), quietly: it may be gone. */
async function learnThread(threadId: string) {
  try {
    const { starterMessage: _starter, ...thread } = await api.getThread(threadId);
    remember(thread);
  } catch (e) {
    dbg("threads", `No thread ${threadId}`, e);
  }
}

/** `following` with `threadId` followed or not (the same object when that is already so). */
function withFollowing(following: Record<string, true>, threadId: string, follow: boolean): Record<string, true> {
  if (!!following[threadId] === follow) return following;
  if (follow) return { ...following, [threadId]: true };
  const { [threadId]: _gone, ...rest } = following;
  return rest;
}

/** Keeps a thread the server sent; with `following` (an answer to you) also whether you follow it. */
function remember(thread: Thread) {
  useThreadStore.setState((s) => ({
    threads: { ...s.threads, [thread.id]: bare(thread) },
    following: thread.following === undefined ? s.following : withFollowing(s.following, thread.id, thread.following),
  }));
}

/** The message's card under it in the channel's lists: the thread it started, or none. */
function setStarterLine(messageId: string | null, thread: Thread | undefined) {
  if (!messageId) return;
  const update = (messages: Message[]) => {
    const i = messages.findIndex((m) => m.id === messageId);
    if (i < 0) return messages;
    const next = [...messages];
    const { thread: _old, ...rest } = next[i];
    next[i] = thread ? { ...rest, thread: bare(thread) } : rest;
    return next;
  };
  useChatStore.setState((s) => {
    const inMessages = s.messages.some((m) => m.id === messageId);
    const inSearch = s.searchResults?.some((m) => m.id === messageId) ?? false;
    if (!inMessages && !inSearch) return s;
    return {
      ...(inMessages && { messages: update(s.messages) }),
      ...(inSearch && s.searchResults && { searchResults: update(s.searchResults) }),
    };
  });
  updateSnapshotMessages(update);
}

export const useThreadStore = create<ThreadState>((set, get) => ({
  threads: {},
  following: {},
  panel: null,
  ...CLEARED_VIEW,
  ...NO_UPLOADS,
  archived: null,

  loadThreads: async (serverId) => {
    try {
      const page = await api.getThreads(serverId);
      if (useChatStore.getState().activeServerId !== serverId) return;
      set((s) => {
        const threads: Record<string, Thread> = {};
        // Archived ones met since stay known (the open one, say); the active ones are as listed.
        for (const thread of Object.values(s.threads)) if (thread.serverId === serverId && thread.archived) threads[thread.id] = thread;
        for (const thread of page.items) threads[thread.id] = bare(thread);
        const following = { ...s.following };
        for (const thread of page.items) {
          if (thread.following) following[thread.id] = true;
          else delete following[thread.id];
        }
        return { threads, following };
      });
      // Subscribed as the text channels are, so their messages and unread marks stay live.
      for (const thread of page.items) gateway.send({ type: "join_channel", channelId: thread.id });
    } catch (e) {
      dbg("threads", "Failed to load threads", e);
    }
  },

  openThread: async (threadId) => {
    let thread = get().threads[threadId];
    if (!thread) {
      try {
        const { starterMessage: _starter, ...found } = await api.getThread(threadId);
        remember(found);
        thread = get().threads[threadId];
      } catch (e) {
        dbg("threads", `No thread ${threadId}`, e);
        return;
      }
    }
    const chat = useChatStore.getState();
    chat.markChannelRead(threadId);
    if (openThreadId(get()) === threadId) return;
    set({ panel: { threadId }, ...CLEARED_VIEW, messagesLoad: "loading" });
    // Its channel opens with it (after the panel is set, which its channel's change keeps).
    if (chat.activeChannelId !== thread.parentChannelId) void chat.selectChannel(thread.parentChannelId);
    gateway.send({ type: "join_channel", channelId: threadId });
    const page = api.getMessages(threadId);
    page.catch(() => {});
    void loadDetails(threadId);
    await showFirstPage(threadId, page);
  },

  startThread: (message) => {
    if (message.thread) {
      void get().openThread(message.thread.id);
      return;
    }
    set({ panel: { from: message, name: "" }, ...CLEARED_VIEW });
  },

  setDraftName: (name) => set((s) => (s.panel && "from" in s.panel ? { panel: { ...s.panel, name } } : s)),

  createThread: async () => {
    const panel = get().panel;
    if (!panel || !("from" in panel)) return null;
    const name = panel.name.trim() || defaultThreadName(panel.from);
    set({ startError: null });
    try {
      const thread = await api.createThread(panel.from.channelId, panel.from.id, name);
      remember(thread);
      setStarterLine(thread.starterMessageId, thread);
      if (get().panel === panel) {
        // New, so empty: nothing to load.
        set({ panel: { threadId: thread.id }, ...CLEARED_VIEW, starter: panel.from });
        gateway.send({ type: "join_channel", channelId: thread.id });
      }
      return thread;
    } catch (e) {
      dbg("threads", "Failed to start a thread", e);
      // Someone started one from it meanwhile: that's the one to be in.
      const existing = e instanceof ApiError && e.status === 409
        ? Object.values(get().threads).find((t) => t.starterMessageId === panel.from.id)
        : undefined;
      if (existing) void get().openThread(existing.id);
      else if (get().panel === panel) set({ startError: "Couldn't start the thread. Try again." });
      return null;
    }
  },

  closePanel: () => set({ panel: null, ...CLEARED_VIEW, ...NO_UPLOADS }),

  loadMoreMessages: async () => {
    const threadId = openThreadId(get());
    const { messageCursor, hasMoreMessages, loadingMessages } = get();
    if (!threadId || !hasMoreMessages || loadingMessages) return;
    set({ loadingMessages: true });
    try {
      const page = await api.getMessages(threadId, messageCursor ?? undefined);
      if (openThreadId(get()) !== threadId) return;
      const reactions = groupReactions(page.reactions ?? []);
      set((s) => ({
        messages: [...page.items, ...s.messages],
        reactions: { ...s.reactions, ...reactions },
        hasMoreMessages: page.hasMore, messageCursor: page.cursor, loadingMessages: false,
      }));
    } catch (e) {
      dbg("threads", "Failed to load older thread messages", e);
      set({ loadingMessages: false });
    }
  },

  retryMessages: async () => {
    const threadId = openThreadId(get());
    if (!threadId || get().messagesLoad !== "error") return;
    set({ messagesLoad: "loading" });
    const page = api.getMessages(threadId);
    page.catch(() => {});
    await showFirstPage(threadId, page);
  },

  sendMessage: async (content) => {
    const { pendingAttachments } = get();
    if (!content.trim() && pendingAttachments.length === 0) return false;
    if (get().panel && "from" in get().panel!) {
      if (!(await get().createThread())) return false;
    }
    const threadId = openThreadId(get());
    if (!threadId) return false;
    const sent = gateway.send({
      type: "send_message",
      channelId: threadId,
      // The server rejects empty content, so attachment-only messages carry a single space.
      content: content || " ",
      ...(pendingAttachments.length > 0 && { attachmentIds: pendingAttachments.map((a) => a.id) }),
    });
    if (!sent) return false;
    if (pendingAttachments.length > 0) set(NO_UPLOADS);
    return true;
  },

  uploadFile: async (file) => {
    const name = file.name;
    const setProgress = (pct: number) => set((s) => ({ uploadProgress: { ...s.uploadProgress, [name]: pct } }));
    setProgress(0);
    try {
      const attachment = await api.uploadFile(file, setProgress);
      set((s) => ({ pendingAttachments: [...s.pendingAttachments, attachment], uploadProgress: { ...s.uploadProgress, [name]: 100 } }));
    } catch (e) {
      dbg("threads", `Upload of ${name} failed`, e);
      set((s) => {
        const { [name]: _, ...rest } = s.uploadProgress;
        return { uploadProgress: rest };
      });
    }
  },

  removePendingAttachment: (id) => set((s) => ({ pendingAttachments: s.pendingAttachments.filter((a) => a.id !== id) })),

  setFollowing: async (threadId, follow) => {
    const before = get().following;
    // Also for a thread this app hasn't listed (an archived one, from its starter message's menu).
    set((s) => ({ following: withFollowing(s.following, threadId, follow) }));
    try {
      await (follow ? api.followThread(threadId) : api.unfollowThread(threadId));
    } catch (e) {
      dbg("threads", "Failed to change following", e);
      set({ following: before });
    }
  },

  renameThread: async (threadId, name) => {
    const thread = await api.renameThread(threadId, name);
    handleThreadUpdate({ type: "thread_update", thread });
  },

  deleteThread: async (threadId) => {
    const thread = get().threads[threadId];
    await api.deleteThread(threadId);
    if (thread) {
      handleThreadDeleted({
        type: "thread_deleted", threadId, parentChannelId: thread.parentChannelId, serverId: thread.serverId,
        starterMessageId: thread.starterMessageId,
      });
    }
  },

  loadArchived: async (channelId, { more = false, search: asked = "" } = {}) => {
    const { archived } = get();
    const serverId = useChatStore.getState().activeServerId;
    if (!serverId || (more && (!archived || archived.channelId !== channelId || !archived.hasMore || archived.loading))) return;
    const search = more && archived ? archived.search : asked.trim();
    const kept = more && archived ? archived.items : [];
    const cursor = more && archived ? archived.cursor : null;
    set({ archived: { channelId, search, items: kept, cursor, hasMore: false, loading: true } });
    // An answer for a list since replaced (another channel, another search) is dropped.
    const current = () => get().archived?.channelId === channelId && get().archived?.search === search;
    try {
      const page = await api.getThreads(serverId, { channelId, archived: true, before: cursor ?? undefined, search: search || undefined });
      if (!current()) return;
      for (const thread of page.items) remember(thread);
      set({ archived: { channelId, search, items: [...kept, ...page.items.map(bare)], cursor: page.cursor, hasMore: page.hasMore, loading: false } });
    } catch (e) {
      dbg("threads", "Failed to load archived threads", e);
      if (current()) set({ archived: { channelId, search, items: kept, cursor: null, hasMore: false, loading: false } });
    }
  },
}));

/**
 * Turns cleaning up old threads on or off for a server (admins), at once here; put back if the
 * server refuses. Everyone else hears of it in `server_updated`.
 */
export async function setThreadCleanup(serverId: string, on: boolean): Promise<void> {
  const put = (value: boolean) => useChatStore.setState((s) => ({
    servers: s.servers.map((sv) => (sv.id === serverId ? { ...sv, threadCleanup: value } : sv)),
  }));
  const before = useChatStore.getState().servers.find((sv) => sv.id === serverId)?.threadCleanup ?? true;
  put(on);
  try {
    await api.updateServer(serverId, { threadCleanup: on });
  } catch (e) {
    put(before);
    throw e;
  }
}

// ── The gateway (events.ts routes these here) ──

/**
 * A message in a thread: shown when the thread is open; otherwise a thread you follow is marked
 * unread, and a mention of you counts on it, with the channel's mutes. It notifies by the same
 * rules (lib/notifications.ts, shouldNotifyThread). Returns false for a message in no known thread.
 */
export function handleThreadMessage({ message, attachments }: WSServerEventOf<"message">): boolean {
  const { threads, following, panel } = useThreadStore.getState();
  const thread = threads[message.channelId];
  if (!thread) return false;
  const msg: Message = attachments?.length ? { ...message, attachments } : message;
  const self = useAuthStore.getState().user;
  const open = openThreadId({ panel }) === thread.id;
  if (open) useThreadStore.setState((s) => (s.messages.some((m) => m.id === msg.id) ? s : { messages: [...s.messages, msg] }));

  if (msg.senderId === self?.id) {
    // Posting in a thread follows it (the server's rule too).
    if (!following[thread.id]) useThreadStore.setState((s) => ({ following: { ...s.following, [thread.id]: true } }));
    return true;
  }
  const followed = !!following[thread.id];
  const parent = useChatStore.getState().channels.find((c) => c.id === thread.parentChannelId);
  const categoryId = parent?.parentId ?? null;
  if (!open) markUnread(thread.id, thread.parentChannelId, categoryId, followed, msg.content, self?.username);
  if (open && document.hasFocus()) return true;
  if (shouldNotifyThread(thread.parentChannelId, categoryId, msg.content, followed, self?.username)) {
    const sender = namesById(useChatStore.getState().members).get(msg.senderId) ?? "Someone";
    playMessageSound();
    showDesktopNotification(`${sender} in ${thread.name}`, msg.content);
  }
  return true;
}

/** Unread for a thread you follow unless its channel or category is muted; a mention counts unless mentions are muted there too. */
function markUnread(threadId: string, channelId: string, categoryId: string | null, followed: boolean, content: string, selfUsername: string | undefined) {
  const notif = useNotifStore.getState();
  const muted = notif.isChannelMuted(channelId) || (!!categoryId && notif.isCategoryMuted(categoryId));
  const mentionMuted = notif.isChannelMentionMuted(channelId) || (!!categoryId && notif.isCategoryMentionMuted(categoryId));
  const unread = followed && !muted;
  const mention = !!selfUsername && isUserMentioned(content, selfUsername) && !mentionMuted;
  if (!unread && !mention) return;
  useChatStore.setState((s) => ({
    ...(unread && { unreadChannels: new Set(s.unreadChannels).add(threadId) }),
    ...(mention && { mentionCounts: { ...s.mentionCounts, [threadId]: (s.mentionCounts[threadId] ?? 0) + 1 } }),
  }));
}

export function handleThreadCreated({ thread }: WSServerEventOf<"thread_created">) {
  if (thread.serverId !== useChatStore.getState().activeServerId) return;
  const self = useAuthStore.getState().user;
  remember(thread.creatorId === self?.id ? { ...thread, following: true } : thread);
  setStarterLine(thread.starterMessageId, thread);
  gateway.send({ type: "join_channel", channelId: thread.id });
}

/** Its name, count, starter or archived state changed: the sidebar, the panel and the card under its starter follow. */
export function handleThreadUpdate({ thread }: WSServerEventOf<"thread_update">) {
  if (thread.serverId !== useChatStore.getState().activeServerId) return;
  const before = useThreadStore.getState().threads[thread.id];
  remember(thread);
  setStarterLine(thread.starterMessageId ?? before?.starterMessageId ?? null, thread.starterMessageId ? thread : undefined);
  // Back from the archive: subscribed again (the server did too), and whether you follow it asked
  // again (an archived thread's isn't listed when the app starts).
  if (before?.archived && !thread.archived) {
    gateway.send({ type: "join_channel", channelId: thread.id });
    void learnThread(thread.id);
  }
  // Archived by the cleanup: following it ended (the server's rule too), so an old thread leaves
  // no unread mark behind.
  if (thread.archived && !before?.archived) {
    useThreadStore.setState((s) => ({ following: withFollowing(s.following, thread.id, false) }));
    useChatStore.getState().markChannelRead(thread.id);
  }
}

export function handleThreadDeleted({ threadId, serverId, starterMessageId }: WSServerEventOf<"thread_deleted">) {
  if (serverId !== useChatStore.getState().activeServerId) return;
  useThreadStore.setState((s) => {
    const { [threadId]: _thread, ...threads } = s.threads;
    const { [threadId]: _following, ...following } = s.following;
    const archived = s.archived && { ...s.archived, items: s.archived.items.filter((t) => t.id !== threadId) };
    const closed = openThreadId(s) === threadId ? { panel: null, ...CLEARED_VIEW, ...NO_UPLOADS } : {};
    return { threads, following, archived, ...closed };
  });
  setStarterLine(starterMessageId, undefined);
  useChatStore.getState().markChannelRead(threadId);
}

/** Applies `update` to the open thread's messages and its starter, when they hold the message (events.ts, updateLists). */
export function updateThreadMessages(messageId: string, update: (messages: Message[]) => Message[]) {
  useThreadStore.setState((s) => {
    const inMessages = s.messages.some((m) => m.id === messageId);
    const isStarter = s.starter?.id === messageId;
    if (!inMessages && !isStarter) return s;
    return {
      ...(inMessages && { messages: update(s.messages) }),
      ...(isStarter && s.starter && { starter: update([s.starter])[0] ?? null }),
    };
  });
}

/** A reaction on one of the open thread's messages (events.ts, react). */
export function reactInThread(messageId: string, emoji: string, userId: string, add: boolean) {
  useThreadStore.setState((s) => {
    if (!s.messages.some((m) => m.id === messageId)) return s;
    const reactions = withReaction(s.reactions, messageId, emoji, userId, add);
    return reactions === s.reactions ? s : { reactions };
  });
}

// ── Following the rest of the app ──

// A server's threads load with it, and again after a reconnect (some may have come or gone).
let loadingFor: string | null = null;
function load(serverId: string | null) {
  if (!serverId || loadingFor === serverId) return;
  loadingFor = serverId;
  void useThreadStore.getState().loadThreads(serverId).finally(() => {
    if (loadingFor === serverId) loadingFor = null;
  });
}

gateway.onConnect(() => load(useChatStore.getState().activeServerId));

useChatStore.subscribe((state, prev) => {
  if (state.activeServerId !== prev.activeServerId) load(state.activeServerId);

  const { panel, threads } = useThreadStore.getState();
  const panelChannel = panel && ("from" in panel ? panel.from.channelId : threads[panel.threadId]?.parentChannelId);
  // The panel belongs to its channel: going elsewhere closes it.
  if (panel && state.activeChannelId !== prev.activeChannelId && state.activeChannelId !== panelChannel) {
    useThreadStore.getState().closePanel();
  }
  // A deleted channel takes its threads along (the server deletes them with it).
  if (state.channels !== prev.channels && state.activeServerId && state.activeServerId === prev.activeServerId) {
    const gone = new Set(prev.channels.filter((c) => !state.channels.some((n) => n.id === c.id)).map((c) => c.id));
    if (gone.size > 0) {
      useThreadStore.setState((s) => ({
        threads: Object.fromEntries(Object.entries(s.threads).filter(([, t]) => !gone.has(t.parentChannelId))),
      }));
    }
  }
  // Search results in a thread say its name: an archived one this app hasn't met is asked for.
  if (state.searchResults && state.searchResults !== prev.searchResults) {
    const known = new Set(state.channels.map((c) => c.id));
    const unknown = new Set(state.searchResults.map((m) => m.channelId).filter((id) => !known.has(id) && !threads[id]));
    for (const id of unknown) void learnThread(id);
  }
});

// Signing out: nothing of one account's threads stays for the next.
useAuthStore.subscribe((state, prev) => {
  if (!prev.user || state.user?.id === prev.user.id) return;
  useThreadStore.setState({ threads: {}, following: {}, panel: null, ...CLEARED_VIEW, ...NO_UPLOADS, archived: null });
});
