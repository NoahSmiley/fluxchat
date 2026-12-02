import { emojiData, twemojiHtml } from "@/lib/emoji.js";

export const CATEGORY_NAMES: Record<string, string> = {
  people: "Smileys & People",
  nature: "Animals & Nature",
  foods: "Food & Drink",
  activity: "Activities",
  places: "Travel & Places",
  objects: "Objects",
  symbols: "Symbols",
  flags: "Flags",
};

/** Each category's tab icon is its first emoji. */
export const CATEGORY_ICONS: string[] = emojiData.categories.map((cat) =>
  twemojiHtml(emojiData.emojis[cat.emojis[0]]?.skins[0]?.native ?? "\u{1F600}"),
);

export const FAVORITES_ICON = "❤️";
