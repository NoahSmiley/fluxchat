import { create } from "zustand";
import type { DMChannel, DMMessage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { messageHeader } from "@/lib/crypto.js";
import {
  DMKeysLocked, KEY_UNAVAILABLE, KeyOutOfDate, NotesNeedKeys, NotSealed, RemovalLost, SendHeld, ServerBehind, ServerTooOld,
} from "@/lib/dm-keys/account.js";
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
  /** Seals and sends `content` to the open conversation, or to `to` (a forward into another DM). */
  sendDM: (content: string, to?: string) => Promise<void>;
  clearDmError: () => void;
  retryEncryptionSetup: () => Promise<void>;
  loadMoreDMMessages: () => Promise<void>;
  searchDMMessages: (query: string) => Promise<void>;
  clearDMSearch: () => void;
}

/**
 * Ids of DMs sent from here the server hasn't answered yet: one it refuses (an `error` naming the id:
 * this computer isn't in the account's key backup on the server now) is said in the conversation.
 */
export const unansweredDMs = new Set<string>();

/** Last-seen messages per conversation, so switching back renders before the refetch lands. */
export const dmSnapshots = new Map<string, Pick<DMState, "dmMessages" | "dmHasMore" | "dmCursor">>();

function snapshotDM(dmChannelId: string, { dmMessages, dmHasMore, dmCursor }: DMState) {
  dmSnapshots.set(dmChannelId, { dmMessages, dmHasMore, dmCursor });
}

/**
 * Whether `dm` is the signed-in person's notes to themselves: the DM whose two people are both
 * them, sealed with their account's key to itself (docs/E2EE.md, "Notes to yourself").
 */
export function isNotes(dm: Pick<DMChannel, "otherUser"> | undefined, selfId: string | undefined): boolean {
  return !!dm && !!selfId && dm.otherUser.id === selfId;
}

/** A message's text, tried with every key that might open it; a placeholder when none does. */
export async function decryptDM(dm: DMChannel | undefined, message: DMMessage): Promise<string> {
  if (!dm) return KEY_UNAVAILABLE;
  return useCryptoStore.getState().decryptDM(dm.id, dm.otherUser.id, message);
}

/**
 * `incoming` without the messages `have` already holds, or that come twice: a message id is shown
 * once, wherever the server repeats it (docs/E2EE.md, "Messages").
 */
export function newMessages(have: DMMessage[], incoming: DMMessage[]): DMMessage[] {
  const seen = new Set(have.map((m) => m.id));
  return incoming.filter((m) => !seen.has(m.id) && seen.add(m.id));
}

export function rememberDecrypted(texts: Record<string, string>) {
  if (Object.keys(texts).length === 0) return;
  useDMStore.setState((s) => ({ decrypted: { ...s.decrypted, ...texts } }));
}

async function decryptPage(dmChannelId: string, messages: DMMessage[]) {
  const dm = useDMStore.getState().dmChannels.find((d) => d.id === dmChannelId);
  if (!dm) return;
  const texts = await Promise.all(messages.map(async (m) => [m.id, await decryptDM(dm, m)] as const));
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
    useCryptoStore.getState().dmsOpened();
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
    set({ showingDMs: true, activeDMChannelId: dmChannelId, dmMessages: [], dmHasMore: false, dmCursor: null, ...cached, loadingDMMessages: !cached });
    gateway.send({ type: "join_dm", dmChannelId });
    useCryptoStore.getState().dmsOpened();

    try {
      const page = await api.getDMMessages(dmChannelId);
      if (get().activeDMChannelId !== dmChannelId) return;
      set({ dmMessages: newMessages([], page.items), dmHasMore: page.hasMore, dmCursor: page.cursor, loadingDMMessages: false });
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

  sendDM: async (content, to) => {
    const { activeDMChannelId: open, dmChannels } = get();
    const activeDMChannelId = to ?? open;
    if (!activeDMChannelId || !content.trim()) return;

    const dm = dmChannels.find((d) => d.id === activeDMChannelId);
    const crypto = useCryptoStore.getState();
    if (!dm || crypto.mode === "starting") {
      set({ dmError: "Encryption keys not available. Try reinitializing encryption." });
      return;
    }
    let ciphertext: string;
    try {
      ciphertext = await crypto.encryptDM(activeDMChannelId, dm.otherUser.id, content);
    } catch (e) {
      dbg("chat", "DM encryption failed:", e);
      const plain = e instanceof DMKeysLocked || e instanceof SendHeld || e instanceof KeyOutOfDate || e instanceof ServerTooOld || e instanceof RemovalLost
        || e instanceof NotSealed || e instanceof NotesNeedKeys || e instanceof ServerBehind;
      set({ dmError: plain ? e.message : "Failed to encrypt message. Try reinitializing encryption." });
      return;
    }
    set({ dmError: null });
    // The server requires an epoch, but DMs don't use MLS; it is always 1. A v2 message is stored
    // under the id it names.
    const id = messageHeader(ciphertext)?.id;
    gateway.send({ type: "send_dm", dmChannelId: activeDMChannelId, ciphertext, mlsEpoch: 1, ...(id && { id }) });
    if (id) {
      unansweredDMs.add(id);
      setTimeout(() => unansweredDMs.delete(id), 60_000);
    }
  },

  clearDmError: () => set({ dmError: null }),

  // Fetches everyone's keys again (they may have changed) and decrypts the conversation again.
  retryEncryptionSetup: async () => {
    set({ dmError: null });
    await useCryptoStore.getState().retry();
    if (useCryptoStore.getState().mode === "starting") {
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
        dmMessages: [...newMessages(s.dmMessages, page.items), ...s.dmMessages],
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

  // The server can't read DMs, so it returns the newest messages and we match on the decrypted
  // text. What is searched for stays here.
  searchDMMessages: async (query) => {
    const { activeDMChannelId: dmChannelId, dmChannels } = get();
    if (!dmChannelId || !query.trim()) return;
    set({ dmSearchQuery: query });

    try {
      const { items } = await api.searchDMMessages(dmChannelId);
      const dm = dmChannels.find((d) => d.id === dmChannelId);
      if (!dm) {
        set({ dmSearchResults: [] });
        return;
      }
      const needle = query.toLowerCase();
      const matches: DMMessage[] = [];
      const texts: Record<string, string> = {};
      for (const msg of items) {
        const text = await decryptDM(dm, msg);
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

// New keys (this computer unlocked, a re-share arrived, someone's key changed): decrypt the open
// conversation again.
useCryptoStore.subscribe((state, prev) => {
  if (state.keysVersion === prev.keysVersion) return;
  const { activeDMChannelId, dmMessages, dmSearchResults } = useDMStore.getState();
  if (activeDMChannelId) void decryptPage(activeDMChannelId, [...dmMessages, ...(dmSearchResults ?? [])]);
});
