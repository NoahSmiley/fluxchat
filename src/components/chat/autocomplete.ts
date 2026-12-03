import type { CustomEmoji } from "@/types/shared.js";
import { searchSections, type PickerCell } from "@/components/emojiPickerData.js";

/** What the text before the caret is asking to complete: "@ali" or ":smi". */
export type Trigger =
  | { kind: "mention"; query: string; start: number }
  | { kind: "emoji"; query: string; start: number };

const MENTION_TRIGGER = /(^|\s)@([A-Za-z0-9_-]*)$/;
/** Emoji need two characters, so a colon in prose ("note: x") doesn't open the list. */
const EMOJI_TRIGGER = /(^|\s):([A-Za-z0-9_+-]{2,})$/;

/** `start` is the index of the "@" or ":" in the text. */
export function findTrigger(beforeCaret: string): Trigger | null {
  const mention = beforeCaret.match(MENTION_TRIGGER);
  if (mention) return { kind: "mention", query: mention[2], start: beforeCaret.length - mention[2].length - 1 };
  const emoji = beforeCaret.match(EMOJI_TRIGGER);
  if (emoji) return { kind: "emoji", query: emoji[2], start: beforeCaret.length - emoji[2].length - 1 };
  return null;
}

/** The best emoji for ":query", custom and standard, ranked as the picker's search ranks them. */
export function emojiSuggestions(query: string, customEmojis: CustomEmoji[], limit = 8): PickerCell[] {
  return searchSections(query, customEmojis)[0].cells.slice(0, limit);
}
