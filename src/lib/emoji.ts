import twemoji from "twemoji";
import data from "@emoji-mart/data";
import type { CustomEmoji } from "@/types/shared.js";
import { API_BASE } from "./serverUrl.js";

interface EmojiEntry {
  id: string;
  name: string;
  keywords?: string[];
  skins: { native: string }[];
}

interface EmojiCategory {
  id: string;
  emojis: string[];
}

/** @emoji-mart/data ships as untyped JSON. */
export const emojiData = data as unknown as { categories: EmojiCategory[]; emojis: Record<string, EmojiEntry> };

export const nativeToId = new Map(Object.entries(emojiData.emojis).map(([id, entry]) => [entry.skins[0].native, id]));

export const TWEMOJI_OPTIONS: TwemojiOptions = {
  folder: "svg",
  ext: ".svg",
  base: "https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/",
  // twemoji passes the matched text first (its typings call it the icon). The emoji id feeds
  // the hover tooltip; crossorigin is required under COEP.
  attributes: (rawText: string) => {
    const id = nativeToId.get(rawText);
    return { crossorigin: "anonymous", ...(id && { "data-emoji-id": `:${id}:` }) };
  },
};

const twemojiCache = new Map<string, string>();

/** twemoji <img> HTML for a native emoji, memoized. */
export function twemojiHtml(native: string): string {
  let html = twemojiCache.get(native);
  if (html === undefined) {
    html = twemoji.parse(native, TWEMOJI_OPTIONS);
    twemojiCache.set(native, html);
  }
  return html;
}

export function customEmojiUrl(emoji: CustomEmoji, apiBase = API_BASE): string {
  return `${apiBase}/files/${emoji.attachmentId}/${emoji.filename}`;
}

/** `:name:` label for an emoji; custom emoji are already in that form. */
export function getEmojiLabel(emoji: string): string {
  if (emoji.startsWith(":") && emoji.endsWith(":")) return emoji;
  const id = nativeToId.get(emoji);
  return id ? `:${id}:` : emoji;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const URL_REGEX = /https?:\/\/[^\s<]+/g;
const MENTION_REGEX = /@([a-zA-Z0-9_-]+)/g;
const CUSTOM_EMOJI_REGEX = /:([a-zA-Z0-9_]+):/g;
const EMOJI_SEQUENCE_REGEX = /\p{Extended_Pictographic}(‍\p{Extended_Pictographic}|️|⃣|[\u{1F3FB}-\u{1F3FF}])*/gu;

export function extractUrls(text: string): string[] {
  return text.match(URL_REGEX) ?? [];
}

/** True if `text` is only whitespace and 1..maxCount emoji (standard or known custom). */
export function isEmojiOnly(text: string, customEmojis: CustomEmoji[], maxCount = 10): boolean {
  if (!text.trim()) return false;
  let customCount = 0;
  const withoutCustom = text.replace(CUSTOM_EMOJI_REGEX, (match, name: string) => {
    if (!customEmojis.some((e) => e.name === name)) return match;
    customCount++;
    return "";
  });
  const standardCount = withoutCustom.match(EMOJI_SEQUENCE_REGEX)?.length ?? 0;
  if (withoutCustom.replace(EMOJI_SEQUENCE_REGEX, "").trim()) return false;
  const total = customCount + standardCount;
  return total > 0 && total <= maxCount;
}

function customEmojiImg(emoji: CustomEmoji, apiBase: string, uploader?: string): string {
  const label = escapeHtml(`:${emoji.name}:`);
  const uploaderAttr = uploader === undefined ? "" : ` data-uploader="${escapeHtml(uploader)}"`;
  return `<img src="${customEmojiUrl(emoji, apiBase)}" alt="${label}" class="custom-emoji" title="${label}"${uploaderAttr}>`;
}

/** Escaped text with known `:name:` custom emoji and native emoji rendered as images. */
function renderPlain(text: string, customEmojis: CustomEmoji[], apiBase: string): string {
  if (!text) return "";
  const html = escapeHtml(text).replace(CUSTOM_EMOJI_REGEX, (match, name: string) => {
    const emoji = customEmojis.find((e) => e.name === name);
    return emoji ? customEmojiImg(emoji, apiBase, emoji.uploaderUsername) : match;
  });
  return twemoji.parse(html, TWEMOJI_OPTIONS);
}

/**
 * Message text as safe HTML: links, @mentions of known members (and @everyone/@here),
 * custom emoji and twemoji. Everything else is escaped.
 */
export function renderMessageContent(
  text: string,
  customEmojis: CustomEmoji[],
  apiBase: string,
  memberUsernames?: Set<string>,
): string {
  if (!text) return "";

  const segments: { start: number; end: number; html: string }[] = [];
  for (const m of text.matchAll(URL_REGEX)) {
    const url = escapeHtml(m[0]);
    segments.push({ start: m.index, end: m.index + m[0].length, html: `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>` });
  }
  if (memberUsernames) {
    for (const m of text.matchAll(MENTION_REGEX)) {
      if (m[1] === "everyone" || m[1] === "here" || memberUsernames.has(m[1])) {
        segments.push({ start: m.index, end: m.index + m[0].length, html: `<span class="mention">${escapeHtml(m[0])}</span>` });
      }
    }
  }
  segments.sort((a, b) => a.start - b.start);

  let html = "";
  let position = 0;
  for (const segment of segments) {
    if (segment.start < position) continue;
    html += renderPlain(text.slice(position, segment.start), customEmojis, apiBase) + segment.html;
    position = segment.end;
  }
  return html + renderPlain(text.slice(position), customEmojis, apiBase);
}

/** A single reaction/emoji value (native char or `:name:`) as HTML. */
export function renderEmoji(emoji: string, customEmojis: CustomEmoji[], apiBase: string): string {
  if (!emoji.startsWith(":") || !emoji.endsWith(":")) return twemoji.parse(emoji, TWEMOJI_OPTIONS);
  const custom = customEmojis.find((e) => e.name === emoji.slice(1, -1));
  return custom ? customEmojiImg(custom, apiBase) : escapeHtml(emoji);
}
