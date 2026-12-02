import twemoji from "twemoji";
import { TWEMOJI_OPTIONS } from "./emoji.js";

// The message inputs are contentEditable divs whose emoji are twemoji <img>s.
// These helpers treat each such <img> as the single character in its alt text.

function forEachNode(root: Node, visit: (node: Node) => boolean | void) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (visit(node) === false) return;
  }
}

const isImage = (node: Node): node is HTMLImageElement => node instanceof HTMLImageElement;

function placeCaret(setStart: (range: Range) => void) {
  const range = document.createRange();
  setStart(range);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Characters from the start of `root` up to `range`'s start. */
export function getCharOffset(root: HTMLElement, range: Range): number {
  let count = 0;
  forEachNode(root, (node) => {
    if (node === range.startContainer) {
      count += range.startOffset;
      return false;
    }
    if (node instanceof Text) count += node.length;
    else if (isImage(node)) count += 1;
  });
  return count;
}

export function setCursorAtOffset(root: HTMLElement, charOffset: number): void {
  let remaining = charOffset;
  let placed = false;
  forEachNode(root, (node) => {
    if (node instanceof Text) {
      if (remaining <= node.length) {
        placeCaret((range) => range.setStart(node, remaining));
        placed = true;
        return false;
      }
      remaining -= node.length;
    } else if (isImage(node)) {
      if (remaining === 0) {
        placeCaret((range) => range.setStartBefore(node));
        placed = true;
        return false;
      }
      remaining -= 1;
    }
  });
  if (!placed) {
    placeCaret((range) => {
      range.selectNodeContents(root);
      range.collapse(false);
    });
  }
}

function plainText(root: Node): string {
  let text = "";
  forEachNode(root, (node) => {
    if (node instanceof Text) text += node.data;
    else if (isImage(node)) text += node.getAttribute("alt") ?? "";
  });
  return text;
}

export function getDivPlainText(div: HTMLElement): string {
  return plainText(div);
}

/** Text between the start of `div` and the caret (for @mention detection). */
export function getTextBeforeCursor(div: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0).cloneRange();
  range.setStart(div, 0);
  return plainText(range.cloneContents());
}

/** Re-renders typed emoji as twemoji images without moving the caret. */
export function twemojifyKeepingCaret(div: HTMLDivElement) {
  const selection = window.getSelection();
  const offset = selection && selection.rangeCount > 0 && div.contains(selection.anchorNode)
    ? getCharOffset(div, selection.getRangeAt(0))
    : 0;
  twemoji.parse(div, TWEMOJI_OPTIONS);
  setCursorAtOffset(div, offset);
}

/** Replaces the content with `text`, twemojified, and puts the caret at `caret` (default: end). */
export function setEditableText(div: HTMLDivElement, text: string, caret = text.length) {
  div.innerText = text;
  twemoji.parse(div, TWEMOJI_OPTIONS);
  setCursorAtOffset(div, caret);
}
