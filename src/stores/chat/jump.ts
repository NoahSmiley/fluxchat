import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import type { ChatState } from "./types.js";
import { groupReactions, useChatStore } from "./store.js";
import { notify } from "./notice.js";

/**
 * Jumping to a message (from a pin, a search result, a forward): its channel opens, the history
 * back to it loads, and the list brings it into view and flashes it (MessageList, on `jumpTarget`).
 * The list stays one unbroken run down to the newest message, so reading on from the message,
 * either way, works as it always does.
 */

export interface JumpTarget {
  channelId: string;
  messageId: string;
  /** When it was sent: whether it lies further back than what is loaded. */
  createdAt: string;
}

const GONE = "That message was deleted.";

/** Each jump outdoes the ones before it. */
let jumps = 0;

/** Resolves once `ready` holds for the chat state (at once if it does now). */
function when(ready: (s: ChatState) => boolean): Promise<void> {
  if (ready(useChatStore.getState())) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = useChatStore.subscribe((s) => {
      if (!ready(s)) return;
      stop();
      resolve();
    });
  });
}

export async function jumpToMessage({ channelId, messageId, createdAt }: JumpTarget): Promise<void> {
  const { getState: get, setState: set } = useChatStore;
  const jump = ++jumps;
  const current = () => jump === jumps && get().activeChannelId === channelId;

  if (get().activeChannelId !== channelId) {
    if (!get().channels.some((c) => c.id === channelId)) {
      // Threads aren't in the channel list: a thread's message opens its thread beside its channel
      // (from its start). Loaded here, as the thread store itself loads the chat store.
      const { useThreadStore } = await import("./threads.js");
      await useThreadStore.getState().openThread(channelId);
      if (jump === jumps && useThreadStore.getState().threads[channelId]) return;
      return notify(GONE);
    }
    await get().selectChannel(channelId);
  } else if (get().searchResults !== null || get().searchQuery) {
    get().clearSearch();
  }

  for (;;) {
    // The channel's first page, or an older one on its way, comes first: the history joins on to it.
    await when((s) => s.activeChannelId !== channelId || (s.messagesLoad !== "loading" && !s.loadingMessages));
    if (!current() || get().messagesLoad === "error") return;
    const { messages, hasMoreMessages, messageCursor } = get();
    if (messages.some((m) => m.id === messageId)) {
      set({ jumpTarget: { channelId, messageId } });
      return;
    }
    // Not where it would be among the messages loaded, and nothing older left to look through.
    // (Times are the server's RFC 3339 strings, which sort as the server sorts them.)
    const oldest = messages[0];
    if (!hasMoreMessages || (oldest && createdAt >= oldest.createdAt)) return notify(GONE);

    set({ loadingMessages: true });
    try {
      const page = await api.getMessagesBackTo(channelId, messageCursor, createdAt);
      // Opening another channel reset the loading state.
      if (get().activeChannelId !== channelId) return;
      const reactions = groupReactions(page.reactions ?? []);
      set((s) => ({
        messages: [...page.items, ...s.messages],
        ...(Object.keys(reactions).length > 0 && { reactions: { ...s.reactions, ...reactions } }),
        hasMoreMessages: page.hasMore,
        messageCursor: page.cursor,
        loadingMessages: false,
      }));
    } catch (e) {
      dbg("chat", `Failed to load history back to ${messageId}`, e);
      if (get().activeChannelId === channelId) set({ loadingMessages: false });
      if (jump === jumps) notify("Couldn't load that message.");
      return;
    }
  }
}
