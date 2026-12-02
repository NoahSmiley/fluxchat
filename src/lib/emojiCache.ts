import type { EmojiFavorites } from "@/types/shared.js";
import { getEmojiFavorites } from "./api/index.js";
import { dbg } from "./debug.js";

/** The user's emoji favorites, kept between picker opens so the picker can render them immediately. */
export const favoritesCache = {
  standard: null as Set<string> | null,
  customIds: null as Set<string> | null,
  set(favorites: EmojiFavorites) {
    this.standard = new Set(favorites.standard);
    this.customIds = new Set(favorites.customIds);
  },
};

export function prefetchEmojiFavorites(): void {
  getEmojiFavorites()
    .then((favorites) => favoritesCache.set(favorites))
    .catch((err) => dbg("emoji", "Failed to prefetch favorites", err));
}
