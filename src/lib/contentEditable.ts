import twemoji from "twemoji";
import { TWEMOJI_OPTIONS } from "./emoji.js";

// The message inputs are contentEditable divs whose emoji are twemoji <img>s and whose line
// breaks are <br>s (or blocks, after a paste). These helpers read them as the plain text they
// stand for: an <img> is its alt text, a <br> or the start of a block is "\n". Offsets count
// characters (UTF-16 units) of that text, so they line up with string indices into it.

const isImage = (node: Node): node is HTMLImageElement => node instanceof HTMLImageElement;
const isBlock = (node: Node) => node.nodeName === "DIV" || node.nodeName === "P";

/** A <br> with nothing after it only holds the last line open; it is not a line break. */
function isTrailingBreak(node: Node, root: Node): boolean {
  for (let n: Node | null = node; n && n !== root; n = n.parentNode) {
    for (let next = n.nextSibling; next; next = next.nextSibling) {
      if (!(next instanceof Text) || next.data !== "") return false;
    }
  }
  return true;
}

/**
 * Walks `root` in document order, calling `visit` with each node, the text it adds and the text
 * before it. Stops early when `visit` returns false.
 */
function walk(root: Node, visit: (node: Node, adds: string, before: string) => boolean | void): string {
  let text = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let adds = "";
    if (node instanceof Text) adds = node.data;
    else if (isImage(node)) adds = node.getAttribute("alt") ?? "";
    else if (node.nodeName === "BR") adds = isTrailingBreak(node, root) ? "" : "\n";
    else if (isBlock(node) && text !== "" && !text.endsWith("\n")) adds = "\n";
    if (visit(node, adds, text) === false) return text;
    text += adds;
  }
  return text;
}

function plainText(root: Node): string {
  return walk(root, () => {});
}

function placeCaret(setStart: (range: Range) => void) {
  const range = document.createRange();
  setStart(range);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Characters of plain text from the start of `root` up to `range`'s start. */
export function getCharOffset(root: HTMLElement, range: Range): number {
  const { startContainer: container, startOffset: offset } = range;
  let result = -1;
  const all = walk(root, (node, _adds, before) => {
    if (node === container && node instanceof Text) {
      result = before.length + offset;
      return false;
    }
    // Inside an element, the caret sits before its child number `offset`...
    if (node.parentNode === container && Array.prototype.indexOf.call(container.childNodes, node) === offset) {
      result = before.length;
      return false;
    }
    // ...or after all its children: the first node past it.
    if (container !== root && !container.contains(node) && container.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
      result = before.length;
      return false;
    }
  });
  return result >= 0 ? result : all.length;
}

export function setCursorAtOffset(root: HTMLElement, charOffset: number): void {
  let placed = false;
  walk(root, (node, adds, before) => {
    const start = before.length;
    if (node instanceof Text) {
      if (charOffset <= start + adds.length) {
        placeCaret((range) => range.setStart(node, Math.max(0, charOffset - start)));
        placed = true;
        return false;
      }
    } else if ((adds || node.nodeName === "BR") && charOffset <= start) {
      // An emoji or a line break (or the <br> holding the last line open): the caret goes before it.
      placeCaret((range) => range.setStartBefore(node));
      placed = true;
      return false;
    }
  });
  if (!placed) {
    placeCaret((range) => {
      range.selectNodeContents(root);
      range.collapse(false);
    });
  }
}

export function getDivPlainText(div: HTMLElement): string {
  return plainText(div);
}

/** Text between the start of `div` and the caret (for @mention and :emoji detection). */
export function getTextBeforeCursor(div: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !div.contains(selection.anchorNode)) return "";
  return plainText(div).slice(0, getCharOffset(div, selection.getRangeAt(0)));
}

/** Re-renders typed emoji as twemoji images without moving the caret. */
export function twemojifyKeepingCaret(div: HTMLDivElement) {
  const selection = window.getSelection();
  const offset = selection && selection.rangeCount > 0 && div.contains(selection.anchorNode)
    ? getCharOffset(div, selection.getRangeAt(0))
    : null;
  twemoji.parse(div, TWEMOJI_OPTIONS);
  if (offset !== null) setCursorAtOffset(div, offset);
}

/** Replaces the content with `text`, twemojified, and puts the caret at `caret` (default: end). */
export function setEditableText(div: HTMLDivElement, text: string, caret = text.length) {
  div.replaceChildren();
  text.split("\n").forEach((line, i) => {
    if (i > 0) div.appendChild(document.createElement("br"));
    if (line) div.appendChild(document.createTextNode(line));
  });
  // A trailing <br> needs another after it to show the empty last line.
  if (text.endsWith("\n")) div.appendChild(document.createElement("br"));
  twemoji.parse(div, TWEMOJI_OPTIONS);
  setCursorAtOffset(div, caret);
}

/** Inserts a line break at the caret (Shift+Enter), as a <br> the plain text reads as "\n". */
export function insertLineBreak(div: HTMLDivElement) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !div.contains(selection.anchorNode)) return;
  const offset = getCharOffset(div, selection.getRangeAt(0));
  const text = plainText(div);
  const selected = selection.toString().length;
  const next = `${text.slice(0, offset)}\n${text.slice(offset + selected)}`;
  setEditableText(div, next, offset + 1);
}
