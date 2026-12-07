import { getCharOffset, getDivPlainText, setCursorAtOffset, setEditableText } from "@/lib/contentEditable.js";

/** Discord's shortcuts in the composer: Mod+B bold, Mod+I italics, Mod+U underline. */
const MARKS: Record<string, string> = { b: "**", i: "*", u: "__" };

/** Whether a run of `run` mark characters around some text already makes it `mark`: *** is both bold and italic. */
const marked = (mark: string, run: number) => (mark === "*" ? run % 2 === 1 : run >= 2);

/**
 * `text` with [start, end) between a pair of `mark`, or taken out of one when it already is (the
 * marks just outside the selection, or at its own ends), and where the selection is after. With
 * nothing selected the pair goes in at the caret, which ends up between them.
 */
export function toggleMark(text: string, start: number, end: number, mark: string): { text: string; start: number; end: number } {
  const char = mark[0];
  const n = mark.length;
  const runBack = (from: number, limit: number) => {
    let k = 0;
    while (from - k - 1 >= limit && text[from - k - 1] === char) k++;
    return k;
  };
  const runOn = (from: number, limit: number) => {
    let k = 0;
    while (from + k < limit && text[from + k] === char) k++;
    return k;
  };
  if (marked(mark, Math.min(runBack(start, 0), runOn(end, text.length)))) {
    return { text: text.slice(0, start - n) + text.slice(start, end) + text.slice(end + n), start: start - n, end: end - n };
  }
  const inside = Math.min(runOn(start, end), runBack(end, start), Math.floor((end - start) / 2));
  if (end > start && marked(mark, inside)) {
    return { text: text.slice(0, start) + text.slice(start + n, end - n) + text.slice(end), start, end: end - 2 * n };
  }
  return { text: text.slice(0, start) + mark + text.slice(start, end) + mark + text.slice(end), start: start + n, end: end + n };
}

/** Selects characters [start, end) of a field's plain text. */
function select(field: HTMLElement, start: number, end: number) {
  const selection = window.getSelection();
  if (!selection) return;
  setCursorAtOffset(field, start);
  const from = selection.getRangeAt(0);
  const [node, offset] = [from.startContainer, from.startOffset];
  setCursorAtOffset(field, end);
  const range = selection.getRangeAt(0).cloneRange();
  range.setStart(node, offset);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * Mod+B, Mod+I or Mod+U in a message field: the selection is marked (or unmarked), or the pair
 * goes in at the caret. Returns the field's new text, or null for any other key.
 */
export function applyFormatShortcut(
  field: HTMLDivElement,
  e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): string | null {
  const mark = MARKS[e.key.toLowerCase()];
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mark || !mod || e.altKey || e.shiftKey) return null;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !field.contains(selection.anchorNode)) return null;
  const range = selection.getRangeAt(0);
  const start = getCharOffset(field, range);
  const endRange = document.createRange();
  endRange.setStart(range.endContainer, range.endOffset);
  const end = getCharOffset(field, endRange);
  const next = toggleMark(getDivPlainText(field), start, end, mark);
  setEditableText(field, next.text, next.start);
  if (next.end > next.start) select(field, next.start, next.end);
  return next.text;
}
