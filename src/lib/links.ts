/**
 * Links in message text, by the same rules as the server's `embeds::urls`, so a message reads the
 * same before and after its embeds arrive:
 *
 * - a link runs to whitespace or an angle bracket;
 * - trailing punctuation isn't part of it, nor is a `)` or `]` it didn't open;
 * - `<https://...>` is a link without an embed (the brackets aren't shown);
 * - each link embeds once, at most five per message.
 */

export const MAX_EMBEDS = 5;

export interface FoundLink {
  url: string;
  /** Where the link text starts and ends in the source. */
  start: number;
  end: number;
  /** Written as `<url>`: shown as a link, never embedded. */
  suppressed: boolean;
}

const SCHEME = /https?:\/\//g;
const TRAILING = new Set([".", ",", ":", ";", "!", "?", "\"", "'", "*", "_", "~"]);

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/** Drops trailing punctuation and closing brackets opened outside the link. */
export function trimLink(raw: string): string {
  let link = raw;
  for (;;) {
    const last = link[link.length - 1];
    if (!last) return link;
    const trim = TRAILING.has(last)
      || (last === ")" && count(link, "(") < count(link, ")"))
      || (last === "]" && count(link, "[") < count(link, "]"));
    if (!trim) return link;
    link = link.slice(0, -1);
  }
}

/** A link starts with http(s)://, so it is a web link if it parses: those schemes need a host. */
function parses(url: string): boolean {
  try {
    return !!new URL(url);
  } catch {
    return false;
  }
}

/**
 * The link text that starts at `start` (at "http://" or "https://"): to whitespace or an angle
 * bracket, trimmed. `valid` when it is a web link; either way nothing in it is another link.
 */
export function linkTextAt(text: string, start: number): { url: string; valid: boolean } {
  const rest = text.slice(start);
  const stop = rest.search(/[\s<>]/);
  const url = trimLink(stop < 0 ? rest : rest.slice(0, stop));
  return { url, valid: parses(url) };
}

/** Every http(s) link in `text`, in order. */
export function findLinks(text: string): FoundLink[] {
  const links: FoundLink[] = [];
  let from = 0;
  for (;;) {
    SCHEME.lastIndex = from;
    const match = SCHEME.exec(text);
    if (!match) return links;
    const start = match.index;
    const { url, valid } = linkTextAt(text, start);
    const end = start + url.length;
    from = Math.max(end, start + 1);
    if (valid) links.push({ url, start, end, suppressed: text[start - 1] === "<" && text[end] === ">" });
  }
}

/** The links in `text` that get embeds: not suppressed, each once, at most five. */
export function embedLinks(text: string): string[] {
  const urls: string[] = [];
  for (const link of findLinks(text)) {
    if (link.suppressed || urls.includes(link.url)) continue;
    urls.push(link.url);
    if (urls.length === MAX_EMBEDS) break;
  }
  return urls;
}
