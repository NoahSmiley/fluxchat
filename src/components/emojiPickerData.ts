import type { CustomEmoji } from "@/types/shared.js";
import { emojiData, nativeToId } from "@/lib/emoji.js";

/** Sentence case for emoji-mart's names: "Grinning Face" reads "Grinning face". */
export function emojiDisplayName(name: string): string {
  return name ? name[0].toUpperCase() + name.slice(1).toLowerCase() : name;
}

/** The picker's grid: 10 cells of 32px per row. Keyboard navigation moves by this many. */
export const GRID_COLUMNS = 10;
export const CELL_SIZE = 32;

export const CATEGORY_NAMES: Record<string, string> = {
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
  custom?: CustomEmoji;
}

/** A titled run of cells; `kind` picks the jump-bar icon. */
export interface PickerSection {
  id: string;
  kind: "recent" | "favorites" | "category" | "custom" | "results";
  title: string;
  cells: PickerCell[];
  /** Shown instead of an empty grid. */
  empty?: string;
  /** Custom sections: the uploader, for the jump bar's avatar. */
  uploader?: { name: string; image: string | null };
}

export function standardCell(native: string): PickerCell | null {
  const id = nativeToId.get(native);
  if (!id) return null;
  const entry = emojiData.emojis[id];
  return { key: `s:${native}`, value: native, native, shortcode: `:${id}:`, name: emojiDisplayName(entry?.name ?? id) };
}

export function customCell(emoji: CustomEmoji): PickerCell {
  return { key: `c:${emoji.id}`, value: `:${emoji.name}:`, custom: emoji, shortcode: `:${emoji.name}:`, name: emoji.name };
}

/** A picked value back to its cell (recents hold values). */
function cellFor(value: string, customByName: Map<string, CustomEmoji>): PickerCell | null {
  if (value.startsWith(":") && value.endsWith(":")) {
    const custom = customByName.get(value.slice(1, -1));
    return custom ? customCell(custom) : null;
  }
  return standardCell(value);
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

/** Custom emoji grouped by uploader, with the current user's first. */
function uploaderGroups(customEmojis: CustomEmoji[], selfId: string | undefined) {
  const groups = new Map<string, { id: string; name: string; image: string | null; emojis: CustomEmoji[] }>();
  for (const emoji of customEmojis) {
    const group = groups.get(emoji.uploaderId);
    if (group) group.emojis.push(emoji);
    else groups.set(emoji.uploaderId, { id: emoji.uploaderId, name: emoji.uploaderUsername, image: emoji.uploaderImage, emojis: [emoji] });
  }
  const list = [...groups.values()];
  const mine = list.findIndex((g) => g.id === selfId);
  if (mine > 0) list.unshift(...list.splice(mine, 1));
  return list;
}

/** Recents, favorites, the standard categories, then custom emoji by uploader. */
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

  const recentCells = recents.map((v) => cellFor(v, customByName)).filter((c): c is PickerCell => !!c);
  if (recentCells.length > 0) sections.push({ id: "recent", kind: "recent", title: "Recently used", cells: recentCells });

  sections.push({
    id: "favorites",
    kind: "favorites",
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
      kind: "category",
      title: CATEGORY_NAMES[category.id] ?? category.id,
      cells: category.emojis
        .map((id) => emojiData.emojis[id]?.skins[0]?.native)
        .map((native) => (native ? standardCell(native) : null))
        .filter((c): c is PickerCell => !!c),
    });
  }

  for (const group of uploaderGroups(customEmojis, selfId)) {
    sections.push({
      id: `custom-${group.id}`,
      kind: "custom",
      title: group.id === selfId ? "Your emoji" : `${group.name}'s emoji`,
      cells: group.emojis.map(customCell),
      uploader: { name: group.name, image: group.image },
    });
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
  return [{ id: "results", kind: "results", title: cells.length ? "Results" : "No results", cells, empty: `Nothing matches "${query.trim()}"` }];
}

/** Rows of cells across sections, for keyboard movement: each section starts a new row. */
export function gridRows(sections: PickerSection[]): PickerCell[][] {
  const rows: PickerCell[][] = [];
  for (const section of sections) {
    for (let i = 0; i < section.cells.length; i += GRID_COLUMNS) rows.push(section.cells.slice(i, i + GRID_COLUMNS));
  }
  return rows;
}
