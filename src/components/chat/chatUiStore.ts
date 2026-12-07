import { create } from "zustand";

/** The message being replied to; replies are sent as a quote of its first line. */
interface ReplyTarget {
  channelId: string;
  messageId: string;
  author: string;
  content: string;
}

interface ChatUiState {
  reply: ReplyTarget | null;
  /** Ping the author of the message being replied to (the quote names them with @). */
  replyPing: boolean;
  /** The message being edited in place. */
  editingId: string | null;
  /** Bumped to ask the composer to take focus (after Reply, after closing an edit). */
  focusTick: number;
  /**
   * Which composer, by its conversation (its draftKey), when more than one is on screen: the
   * channel's and an open thread's. Null asks whichever there is.
   */
  focusKey: string | null;
  /**
   * Text moved into one conversation's composer from another (Reply in thread: the reply you were
   * writing goes to the thread). That composer, by its draftKey, takes it once and focuses.
   */
  handoff: { key: string; text: string } | null;
  startReply: (target: ReplyTarget) => void;
  cancelReply: () => void;
  setReplyPing: (ping: boolean) => void;
  startEditing: (messageId: string) => void;
  /** `key`: the conversation whose composer takes focus after. */
  stopEditing: (key?: string | null) => void;
  focusComposer: (key?: string | null) => void;
  handOff: (key: string, text: string) => void;
  /** The composer took the handed-off text. */
  tookHandoff: () => void;
}

/** Chat state that lives only in this window: replying, editing, composer focus. */
export const useChatUi = create<ChatUiState>((set) => ({
  reply: null,
  replyPing: true,
  editingId: null,
  focusTick: 0,
  focusKey: null,
  handoff: null,
  startReply: (reply) => set((s) => ({ reply, editingId: null, focusTick: s.focusTick + 1, focusKey: reply.channelId })),
  cancelReply: () => set({ reply: null }),
  setReplyPing: (replyPing) => set({ replyPing }),
  startEditing: (editingId) => set({ editingId }),
  stopEditing: (key = null) => set((s) => ({ editingId: null, focusTick: s.focusTick + 1, focusKey: key })),
  focusComposer: (key = null) => set((s) => ({ focusTick: s.focusTick + 1, focusKey: key })),
  handOff: (key, text) => set({ handoff: { key, text } }),
  tookHandoff: () => set({ handoff: null }),
}));

const LAST_SEEN_KEY = "flux-chat-last-seen";

function readLastSeen(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LAST_SEEN_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * The newest message you have seen in each channel, kept on this device, so coming back to a
 * channel can draw the unread divider where you left off.
 */
export const lastSeen = {
  get(channelId: string): string | undefined {
    return readLastSeen()[channelId];
  },
  set(channelId: string, messageId: string) {
    const all = readLastSeen();
    if (all[channelId] === messageId) return;
    all[channelId] = messageId;
    try {
      localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(all));
    } catch {
      // Storage full or blocked: the divider just won't survive a reload.
    }
  },
};
