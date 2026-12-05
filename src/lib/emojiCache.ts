import { create } from "zustand";
import { getEmojiFavorites } from "./api/index.js";
import { dbg } from "./debug.js";

/** The user's emoji favorites, kept between picker opens so the picker can render them immediately. */
export const useEmojiFavorites = create(() => ({ standard: new Set<string>(), customIds: new Set<string>() }));

export function prefetchEmojiFavorites(): void {
  getEmojiFavorites()
    .then((favorites) => useEmojiFavorites.setState({ standard: new Set(favorites.standard), customIds: new Set(favorites.customIds) }))
    .catch((err) => dbg("emoji", "Failed to prefetch favorites", err));
}
