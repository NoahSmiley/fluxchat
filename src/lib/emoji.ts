import twemoji, { type TwemojiOptions } from "twemoji";
import data, { type EmojiMartData } from "@emoji-mart/data";
import type { CustomEmoji } from "@/types/shared.js";
import { findLinks } from "./links.js";
import { API_BASE } from "./serverUrl.js";
import { TWEMOJI_FILES } from "./twemojiFiles.js";

/** The package types its JSON but doesn't declare it as the default export. */
export const emojiData = data as EmojiMartData;

export const nativeToId = new Map(Object.entries(emojiData.emojis).map(([id, entry]) => [entry.skins[0].native, id]));

// ── The images: Twemoji, bundled ──
//
// Every standard emoji is an image from public/emoji: Twemoji 15.0.3, jdecked's maintained
// release, the one the "twemoji" parser in package.json comes from, at the picker's Unicode
// version (Emoji 15.0). scripts/twemoji.mjs copies the images and lists them in twemojiFiles.ts.
// Only what is listed becomes an image (anything newer stays text), so nothing is fetched from the
// network and no image is ever missing.

let bundled: Set<string> | undefined;
/** Whether public/emoji has the image Twemoji names `icon` ("1f600", "1f44d-1f3fd"). */
const isBundled = (icon: string) => (bundled ??= new Set(TWEMOJI_FILES.split(" "))).has(icon);

/** Twemoji's name for an emoji's image: its code points, without U+FE0F unless it has a joiner. */
const iconOf = (text: string) => twemoji.convert.toCodePoint(text.includes("\u200D") ? text : text.replace(/\uFE0F/g, ""));

/** The bundled image of one emoji (as the picker lists them), or null when there is none. */
export function emojiIcon(native: string): string | null {
  const icon = iconOf(native);
  return isBundled(icon) ? icon : null;
}

/** The URL of a bundled image (from emojiIcon). */
export function emojiImageUrl(icon: string): string {
  return `${import.meta.env.BASE_URL}emoji/${icon}.svg`;
}

export const TWEMOJI_OPTIONS: TwemojiOptions = {
  // Only what is bundled becomes an image; anything else stays text.
  callback: (icon) => (isBundled(icon) ? emojiImageUrl(icon) : false),
  // twemoji passes the matched text first (its typings call it the icon). The emoji id feeds
  // the hover tooltip.
  attributes: (rawText: string) => {
    const id = nativeToId.get(rawText);
    return id ? { "data-emoji-id": `:${id}:` } : {};
  },
};

export function customEmojiUrl(emoji: CustomEmoji, apiBase = API_BASE): string {
  return `${apiBase}/files/${emoji.attachmentId}/${emoji.filename}`;
}

/** `:name:` label for an emoji; custom emoji are already in that form. */
export function getEmojiLabel(emoji: string): string {
  const id = nativeToId.get(emoji);
  return id ? `:${id}:` : emoji;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const MENTION_REGEX = /@([a-zA-Z0-9_-]+)/g;
const CUSTOM_EMOJI_REGEX = /:([a-zA-Z0-9_]+):/g;
/** What can sit between the emoji of an emoji-only message: spaces, and selectors or joiners the parser leaves. */
const BETWEEN_EMOJI = /[\s\uFE0F\u200D]/g;

/** True if `text` is only whitespace and 1 to 10 emoji drawn as images (standard or known custom). */
export function isEmojiOnly(text: string, customEmojis: CustomEmoji[]): boolean {
  let count = 0;
  const withoutCustom = text.replace(CUSTOM_EMOJI_REGEX, (match, name: string) => {
    if (!customEmojis.some((e) => e.name === name)) return match;
    count++;
    return "";
  });
  const rest = twemoji.replace(withoutCustom, (raw: string) => {
    if (!isBundled(iconOf(raw))) return raw;
    count++;
    return "";
  });
  return count > 0 && count <= 10 && rest.replace(BETWEEN_EMOJI, "") === "";
}

function customEmojiImg(emoji: CustomEmoji, apiBase: string, uploader?: string): string {
  const label = escapeHtml(`:${emoji.name}:`);
  const uploaderAttr = uploader === undefined ? "" : ` data-uploader="${escapeHtml(uploader)}"`;
  return `<img src="${escapeHtml(customEmojiUrl(emoji, apiBase))}" alt="${label}" class="custom-emoji" title="${label}"${uploaderAttr}>`;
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
 * custom emoji and twemoji. Everything else is escaped. A mention of someone with a nickname in
 * `nicknames` shows the nickname, as Discord's do, keeping the username it names in
 * `data-username`: the text still mentions the username.
 */
export function renderMessageContent(
  text: string,
  customEmojis: CustomEmoji[],
  apiBase: string,
  memberUsernames?: Set<string>,
  nicknames?: ReadonlyMap<string, string>,
): string {
  const segments: { start: number; end: number; html: string }[] = [];
  for (const link of findLinks(text)) {
    const url = escapeHtml(link.url);
    // `<url>` is a link without an embed; the brackets aren't shown.
    const [start, end] = link.suppressed ? [link.start - 1, link.end + 1] : [link.start, link.end];
    segments.push({ start, end, html: `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>` });
  }
  if (memberUsernames) {
    for (const m of text.matchAll(MENTION_REGEX)) {
      if (m[1] === "everyone" || m[1] === "here" || memberUsernames.has(m[1])) {
        const nickname = nicknames?.get(m[1]);
        const html = nickname
          ? `<span class="mention" data-username="${escapeHtml(m[1])}">@${escapeHtml(nickname)}</span>`
          : `<span class="mention">${escapeHtml(m[0])}</span>`;
        segments.push({ start: m.index, end: m.index + m[0].length, html });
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
