import { create } from "zustand";
import type { DMChannel, DMMessage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { decryptMessage, encrypt } from "@/lib/crypto.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useChatStore } from "@/stores/chat/store.js";
import { useCryptoStore } from "@/stores/crypto.js";

const SEARCH_RESULT_LIMIT = 50;

export interface DMState {
  showingDMs: boolean;
  dmChannels: DMChannel[];
  activeDMChannelId: string | null;
  dmMessages: DMMessage[];
  dmHasMore: boolean;
  dmCursor: string | null;
  /** Decrypted text by message id. DMs stay end-to-end encrypted; plaintext only lives here. */
  decrypted: Record<string, string>;
  dmSearchQuery: string;
  dmSearchResults: DMMessage[] | null;
  dmError: string | null;
  loadingDMMessages: boolean;

  showDMs: () => void;
  loadDMChannels: () => Promise<void>;
  selectDM: (dmChannelId: string) => Promise<void>;
  openDM: (userId: string) => Promise<void>;
  sendDM: (content: string) => Promise<void>;
  clearDmError: () => void;
  retryEncryptionSetup: () => Promise<void>;
  loadMoreDMMessages: () => Promise<void>;
  searchDMMessages: (query: string) => Promise<void>;
  clearDMSearch: () => void;
}

interface DMSnapshot {
  messages: DMMessage[];
  hasMore: boolean;
  cursor: string | null;
}

/** Last-seen messages per conversation, so switching back renders before the refetch lands. */
export const dmSnapshots = new Map<string, DMSnapshot>();

function snapshotDM(dmChannelId: string, state: DMState) {
  dmSnapshots.set(dmChannelId, { messages: state.dmMessages, hasMore: state.dmHasMore, cursor: state.dmCursor });
}

/** The conversation key, or null when it can't be derived (decryption then yields a placeholder). */
export async function getDMKey(dmChannelId: string, otherUserId: string): Promise<CryptoKey | null> {
  const crypto = useCryptoStore.getState();
  if (!crypto.keyPair) return null;
  try {
    return await crypto.getDMKey(dmChannelId, otherUserId);
  } catch {
    return null;
  }
}

export function rememberDecrypted(texts: Record<string, string>) {
  if (Object.keys(texts).length === 0) return;
  useDMStore.setState((s) => ({ decrypted: { ...s.decrypted, ...texts } }));
}

async function decryptPage(dmChannelId: string, messages: DMMessage[]) {
  const dm = useDMStore.getState().dmChannels.find((d) => d.id === dmChannelId);
  if (!dm) return;
  const key = await getDMKey(dmChannelId, dm.otherUser.id);
  const texts = await Promise.all(messages.map(async (m) => [m.id, await decryptMessage(m.ciphertext, key)] as const));
  rememberDecrypted(Object.fromEntries(texts));
}

export const useDMStore = create<DMState>((set, get) => ({
  showingDMs: false,
  dmChannels: [],
  activeDMChannelId: null,
  dmMessages: [],
  dmHasMore: false,
  dmCursor: null,
  decrypted: {},
  dmSearchQuery: "",
  dmSearchResults: null,
  dmError: null,
  loadingDMMessages: false,

  showDMs: () => {
    useChatStore.getState().leaveServerView();
    set({ showingDMs: true });
    get().loadDMChannels();
  },

  loadDMChannels: async () => {
    const known = new Set(get().dmChannels.map((d) => d.id));
    try {
      const fetched = await api.getDMChannels();
      // showDMs() and openDM() run together: a DM created while this request was in
      // flight is missing from the response, so keep the ones added meanwhile.
      set((s) => ({
        dmChannels: [...fetched, ...s.dmChannels.filter((d) => !known.has(d.id) && !fetched.some((f) => f.id === d.id))],
      }));
    } catch (e) {
      dbg("chat", "Failed to load DM channels", e);
    }
  },

  selectDM: async (dmChannelId) => {
    const { activeDMChannelId: previous, showingDMs } = get();
    if (previous === dmChannelId && showingDMs) return;

    useChatStore.getState().leaveServerView();
    if (previous && previous !== dmChannelId) {
      snapshotDM(previous, get());
      gateway.send({ type: "leave_dm", dmChannelId: previous });
    }

    const cached = dmSnapshots.get(dmChannelId);
    set({
      showingDMs: true,
      activeDMChannelId: dmChannelId,
      dmMessages: cached?.messages ?? [],
      dmHasMore: cached?.hasMore ?? false,
      dmCursor: cached?.cursor ?? null,
      loadingDMMessages: !cached,
    });
    gateway.send({ type: "join_dm", dmChannelId });

    try {
      const page = await api.getDMMessages(dmChannelId);
      if (get().activeDMChannelId !== dmChannelId) return;
      set({ dmMessages: page.items, dmHasMore: page.hasMore, dmCursor: page.cursor, loadingDMMessages: false });
      snapshotDM(dmChannelId, get());
      await decryptPage(dmChannelId, page.items);
    } catch (e) {
      dbg("chat", `Failed to load DM ${dmChannelId}`, e);
      if (get().activeDMChannelId === dmChannelId) set({ loadingDMMessages: false });
    }
  },

  openDM: async (userId) => {
    const existing = get().dmChannels.find((d) => d.otherUser.id === userId);
    if (existing) return get().selectDM(existing.id);

    // Blank the view right away so the previous conversation doesn't linger while the DM is created.
    const { activeDMChannelId: previous } = get();
    if (previous) snapshotDM(previous, get());
    set({ dmMessages: [], activeDMChannelId: null, loadingDMMessages: true });
    try {
      const dm = await api.createDM(userId);
      set((s) => ({ dmChannels: s.dmChannels.some((d) => d.id === dm.id) ? s.dmChannels : [...s.dmChannels, dm] }));
      await get().selectDM(dm.id);
    } catch (e) {
      dbg("chat", "Failed to open DM", e);
      set({ loadingDMMessages: false });
    }
  },

  sendDM: async (content) => {
    const { activeDMChannelId, dmChannels } = get();
    if (!activeDMChannelId || !content.trim()) return;

    const dm = dmChannels.find((d) => d.id === activeDMChannelId);
    const crypto = useCryptoStore.getState();
    if (!dm || !crypto.keyPair) {
      set({ dmError: "Encryption keys not available. Try reinitializing encryption." });
      return;
    }
    let ciphertext: string;
    try {
      ciphertext = await encrypt(content, await crypto.getDMKey(activeDMChannelId, dm.otherUser.id));
    } catch (e) {
      dbg("chat", "DM encryption failed:", e);
      set({ dmError: "Failed to encrypt message. Try reinitializing encryption." });
      return;
    }
    set({ dmError: null });
    // The server requires an epoch, but DMs don't use MLS; it is always 1.
    gateway.send({ type: "send_dm", dmChannelId: activeDMChannelId, ciphertext, mlsEpoch: 1 });
  },

  clearDmError: () => set({ dmError: null }),

  retryEncryptionSetup: async () => {
    set({ dmError: null });
    useCryptoStore.setState({ initialized: false });
    await useCryptoStore.getState().initialize();
    if (!useCryptoStore.getState().keyPair) {
      set({ dmError: "Encryption setup failed. Please restart the app." });
    }
  },

  loadMoreDMMessages: async () => {
    const { activeDMChannelId: dmChannelId, dmCursor, dmHasMore, loadingDMMessages } = get();
    if (!dmChannelId || !dmHasMore || loadingDMMessages) return;

    set({ loadingDMMessages: true });
    try {
      const page = await api.getDMMessages(dmChannelId, dmCursor ?? undefined);
      if (get().activeDMChannelId !== dmChannelId) return;
      set((s) => ({
        dmMessages: [...page.items, ...s.dmMessages],
        dmHasMore: page.hasMore,
        dmCursor: page.cursor,
        loadingDMMessages: false,
      }));
      await decryptPage(dmChannelId, page.items);
    } catch (e) {
      dbg("chat", "Failed to load older DMs", e);
      if (get().activeDMChannelId === dmChannelId) set({ loadingDMMessages: false });
    }
  },

  // The server can't read DMs, so it returns candidates and we match on the decrypted text.
  searchDMMessages: async (query) => {
    const { activeDMChannelId: dmChannelId, dmChannels } = get();
    if (!dmChannelId || !query.trim()) return;
    set({ dmSearchQuery: query });

    try {
      const { items } = await api.searchDMMessages(dmChannelId, query);
      const dm = dmChannels.find((d) => d.id === dmChannelId);
      if (!dm) {
        set({ dmSearchResults: [] });
        return;
      }
      const key = await getDMKey(dmChannelId, dm.otherUser.id);
      const needle = query.toLowerCase();
      const matches: DMMessage[] = [];
      const texts: Record<string, string> = {};
      for (const msg of items) {
        const text = await decryptMessage(msg.ciphertext, key);
        if (text.toLowerCase().includes(needle)) {
          matches.push(msg);
          texts[msg.id] = text;
          if (matches.length >= SEARCH_RESULT_LIMIT) break;
        }
      }
      rememberDecrypted(texts);
      set({ dmSearchResults: matches });
    } catch (e) {
      dbg("chat", "DM search failed", e);
      set({ dmSearchResults: [] });
    }
  },

  clearDMSearch: () => set({ dmSearchQuery: "", dmSearchResults: null }),
}));
