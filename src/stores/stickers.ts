import { create } from "zustand";
import type { Sticker } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { useChatStore } from "@/stores/chat/store.js";

/**
 * The server's sticker set (crates/server/src/routes/stickers.rs), loaded when something first
 * shows a sticker or the picker's Stickers tab, and again whenever the server says the set changed
 * (`stickers_changed`), so every picker and message stays current without a reload.
 */
interface StickerState {
  /** Each server's set, in upload order, once loaded. */
  sets: Record<string, Sticker[]>;
  /** Loads (or reloads) a server's set; calls made while one is on its way share it. */
  load: (serverId: string) => Promise<Sticker[]>;
}

const loading = new Map<string, Promise<Sticker[]>>();

export const useStickerStore = create<StickerState>((set) => ({
  sets: {},
  load: (serverId) => {
    let pending = loading.get(serverId);
    if (!pending) {
      pending = api.getStickers(serverId)
        .then((stickers) => {
          set((s) => ({ sets: { ...s.sets, [serverId]: stickers } }));
          return stickers;
        })
        .catch((e) => {
          dbg("stickers", `Loading the stickers of ${serverId} failed`, e);
          throw e;
        })
        .finally(() => loading.delete(serverId));
      loading.set(serverId, pending);
    }
    return pending;
  },
}));

/** Whose stickers show: the open server's, or in the DMs the community's (one server per Flux). */
export function useStickerServerId(): string | null {
  return useChatStore((s) => s.activeServerId ?? s.servers[0]?.id ?? null);
}

/** A sticker of any loaded set. */
export function findSticker(id: string): Sticker | undefined {
  for (const stickers of Object.values(useStickerStore.getState().sets)) {
    const found = stickers.find((s) => s.id === id);
    if (found) return found;
  }
  return undefined;
}

/** Where a sticker's image is served: the one address the picker, messages and preloading share. */
export function stickerUrl(sticker: Sticker): string {
  return api.getFileUrl(sticker.attachmentId, sticker.filename);
}
