/** Stickers you sent lately, newest first, kept on this computer. */

const KEY = "flux-sticker-recents";
const MAX = 24;

export function loadStickerRecents(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string").slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export function recordStickerRecent(id: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([id, ...loadStickerRecents().filter((r) => r !== id)].slice(0, MAX)));
  } catch {
    // Storage is full or unavailable: recents are a convenience.
  }
}
