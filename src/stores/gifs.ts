import { create } from "zustand";
import type { Gif, GifStatus } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { gateway } from "@/lib/ws.js";

/**
 * GIFs (crates/server/src/gifs): whether the server has them on, and your favorites. Search and
 * trending live in the picker's tab; everything goes through the server, which holds the key.
 */
interface GifState {
  /** Null until the server has said. */
  status: GifStatus | null;
  /** Your favorites' ids (newest first) and those the provider still has, once loaded. */
  favorites: { ids: string[]; gifs: Gif[] } | null;
  loadStatus: () => Promise<void>;
  loadFavorites: () => Promise<void>;
  /** Adds or removes a favorite; the star follows at once and goes back if the server says no. */
  toggleFavorite: (gif: Gif) => Promise<void>;
}

let statusLoad: Promise<void> | null = null;

export const useGifStore = create<GifState>((set, get) => ({
  status: null,
  favorites: null,

  loadStatus: () => {
    statusLoad ??= api.getGifStatus()
      .then((status) => set({ status }))
      .catch((e) => dbg("gifs", "Loading the GIF status failed", e))
      .finally(() => {
        statusLoad = null;
      });
    return statusLoad;
  },

  loadFavorites: async () => {
    const favorites = await api.getGifFavorites();
    set({ favorites });
  },

  toggleFavorite: async (gif) => {
    const before = get().favorites ?? { ids: [], gifs: [] };
    const had = before.ids.includes(gif.id);
    set({
      favorites: had
        ? { ids: before.ids.filter((id) => id !== gif.id), gifs: before.gifs.filter((g) => g.id !== gif.id) }
        : { ids: [gif.id, ...before.ids], gifs: [gif, ...before.gifs] },
    });
    try {
      await (had ? api.removeGifFavorite(gif.id) : api.addGifFavorite(gif.id));
    } catch (e) {
      dbg("gifs", "Changing a favorite failed", e);
      set({ favorites: before });
      throw e;
    }
  },
}));

/**
 * GIFs this app sent in a DM, by their link: its own message shows the animation the picker
 * already loaded, so the server is told nothing about it (docs/E2EE.md, "Links and search").
 */
export const sentInDm = new Map<string, Gif>();

// Asked on every connection: the composer's GIF button and a DM's GIF tiles follow it, and a
// server restarted with a key (or without one) says so.
gateway.onConnect(() => {
  void useGifStore.getState().loadStatus();
});
