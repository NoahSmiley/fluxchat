import type { CustomEmoji } from "@/types/shared.js";
import { emojiData, emojiIcon, nativeToId } from "@/lib/emoji.js";

/** The picker's grid: 10 cells of 32px per row. Keyboard navigation moves by this many. */
export const GRID_COLUMNS = 10;
export const CELL_SIZE = 32;

const CATEGORY_NAMES: Record<string, string> = {
  people: "Smileys and people",
  nature: "Animals and nature",
  foods: "Food and drink",
  activity: "Activities",
  places: "Travel and places",
  objects: "Objects",
  symbols: "Symbols",
  flags: "Flags",
};

/** One emoji in the grid. */
export interface PickerCell {
  key: string;
  /** What gets inserted or reacted with: the native character, or ":name:" for custom emoji. */
  value: string;
  /** ":grinning:" */
  shortcode: string;
  /** "Grinning face" */
  name: string;
  native?: string;
  /** Standard emoji: its bundled Twemoji image (lib/emoji.ts). */
  icon?: string;
  custom?: CustomEmoji;
}

/** A titled run of cells. */
export interface PickerSection {
  id: string;
  title: string;
  cells: PickerCell[];
  /** Shown instead of an empty grid. */
  empty?: string;
  /** Custom sections: the uploader, for the jump bar's avatar. */
  uploader?: { name: string; image: string | null };
}

/** A standard emoji, if it has a bundled image: the picker offers nothing that would show as text. */
function standardCell(native: string): PickerCell | null {
  const id = nativeToId.get(native);
  const icon = emojiIcon(native);
  if (!id || !icon) return null;
  // Sentence case for emoji-mart's names: "Grinning Face" reads "Grinning face".
  const name = emojiData.emojis[id]?.name ?? id;
  return { key: `s:${native}`, value: native, native, icon, shortcode: `:${id}:`, name: name[0].toUpperCase() + name.slice(1).toLowerCase() };
}

function customCell(emoji: CustomEmoji): PickerCell {
  return { key: `c:${emoji.id}`, value: `:${emoji.name}:`, custom: emoji, shortcode: `:${emoji.name}:`, name: emoji.name };
}

// ── Recents: kept on this device ──

const RECENT_KEY = "flux-emoji-recent";
const RECENT_MAX = GRID_COLUMNS * 2;

export function loadRecents(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function recordRecent(value: string) {
  const next = [value, ...loadRecents().filter((v) => v !== value)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked: recents just won't persist.
  }
}

/** Recents, favorites, the standard categories, then custom emoji by uploader (yours first). */
export function buildSections({ customEmojis, standardFavorites, customFavoriteIds, recents, selfId }: {
  customEmojis: CustomEmoji[];
  standardFavorites: Set<string>;
  customFavoriteIds: Set<string>;
  recents: string[];
  selfId: string | undefined;
}): PickerSection[] {
  const customByName = new Map(customEmojis.map((e) => [e.name, e]));
  const customById = new Map(customEmojis.map((e) => [e.id, e]));
  const sections: PickerSection[] = [];

  // Recents hold picked values: a native character, or ":name:" for a custom emoji.
  const recentCells = recents.map((v) => {
    if (!v.startsWith(":") || !v.endsWith(":")) return standardCell(v);
    const custom = customByName.get(v.slice(1, -1));
    return custom ? customCell(custom) : null;
  }).filter((c): c is PickerCell => !!c);
  if (recentCells.length > 0) sections.push({ id: "recent", title: "Recently used", cells: recentCells });

  sections.push({
    id: "favorites",
    title: "Favorites",
    cells: [
      ...[...standardFavorites].map(standardCell),
      ...[...customFavoriteIds].map((id) => customById.get(id)).map((e) => (e ? customCell(e) : null)),
    ].filter((c): c is PickerCell => !!c),
    empty: "Right-click an emoji to add it here",
  });

  for (const category of emojiData.categories) {
    sections.push({
      id: category.id,
      title: CATEGORY_NAMES[category.id] ?? category.id,
      cells: category.emojis
        .map((id) => emojiData.emojis[id]?.skins[0]?.native)
        .map((native) => (native ? standardCell(native) : null))
        .filter((c): c is PickerCell => !!c),
    });
  }

  const byUploader = new Map<string, CustomEmoji[]>();
  for (const emoji of customEmojis) {
    const group = byUploader.get(emoji.uploaderId);
    if (group) group.push(emoji);
    else byUploader.set(emoji.uploaderId, [emoji]);
  }
  const groups = [...byUploader.values()];
  const mine = groups.findIndex((g) => g[0].uploaderId === selfId);
  if (mine > 0) groups.unshift(...groups.splice(mine, 1));
  for (const emojis of groups) {
    const { uploaderId, uploaderUsername: name, uploaderImage: image } = emojis[0];
    sections.push({ id: `custom-${uploaderId}`, title: uploaderId === selfId ? "Your emoji" : `${name}'s emoji`, cells: emojis.map(customCell), uploader: { name, image } });
  }
  return sections;
}

/** Search across custom and standard emoji: shortcodes first, then names and keywords. */
export function searchSections(query: string, customEmojis: CustomEmoji[]): PickerSection[] {
  const q = query.trim().toLowerCase().replace(/^:|:$/g, "");
  const scored: [number, PickerCell][] = [];
  for (const emoji of customEmojis) {
    const name = emoji.name.toLowerCase();
    const score = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 3 : -1;
    if (score >= 0) scored.push([score, customCell(emoji)]);
  }
  for (const [id, entry] of Object.entries(emojiData.emojis)) {
    const name = entry.name.toLowerCase();
    const score = id === q ? 0 : id.startsWith(q) ? 2
      : id.includes(q) || name.includes(q) ? 4
      : entry.keywords.some((k) => k.startsWith(q)) ? 5 : -1;
    if (score < 0) continue;
    const cell = standardCell(entry.skins[0].native);
    if (cell) scored.push([score, cell]);
  }
  const cells = scored.sort((a, b) => a[0] - b[0]).map(([, cell]) => cell);
  return [{ id: "results", title: cells.length ? "Results" : "No results", cells, empty: `Nothing matches "${query.trim()}"` }];
}
