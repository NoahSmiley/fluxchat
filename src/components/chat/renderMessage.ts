import type { CustomEmoji, Embed } from "@/types/shared.js";
import { escapeHtml, isEmojiOnly, renderMessageContent } from "@/lib/emoji.js";
import { embedLinks, findLinks, trimLink } from "@/lib/links.js";
import { parseMarkup, plainTextOf, type Block, type Inline, type ListBlock, type MarkupContext } from "@/lib/markdown.js";
import { isUserMentioned } from "@/lib/mention.js";
import "./formatting/formatting.css";
import { stickerIdOf, stickerLabel } from "@/lib/stickers.js";

/**
 * Message text to HTML for the chat list: Discord's formatting (lib/markdown.ts parses it; this
 * draws it) with links, mentions and emoji in the text (renderMessageContent), and reply quotes.
 * Code is never parsed for formatting, mentions or emoji. Plain text in, so other clients still
 * read the raw message as Markdown. Everything is escaped and every attribute quoted; masked
 * links carry no target, so only the window's guard (formatting/MessageGuard.tsx) opens them.
 */

/** Replies are a quote of the original's first line: "> @noah: snippet" (or "> noah: snippet" without the ping). */
const REPLY_LINE = /^> (@?)([A-Za-z0-9_-]+): (.*)$/;
// Code as the server's embed rules blank it (embeds::urls), so both pick the same links.
const FENCE = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const REPLY_SNIPPET_LENGTH = 120;

export interface ReplyQuote {
  /** The quoted author's username, as the quote names them. */
  author: string;
  /** The quoted snippet, as plain text. */
  text: string;
  /**
   * The snippet as a server shows it: its mentions by nickname (`@Maya R.` for `@maya`). Only when
   * it differs from `text`, which finding the quoted message goes by.
   */
  shown?: string;
  /** The reply pinged the author (the quote names them with @). */
  ping: boolean;
}

export interface RenderContext {
  customEmojis: CustomEmoji[];
  apiBase: string;
  memberNames: Set<string>;
  selfUsername?: string;
  /**
   * In a server, the nicknames of those who have one, by username (lib/names.ts): their mentions
   * show the nickname. Not in direct messages, which keep usernames.
   */
  nicknames?: ReadonlyMap<string, string>;
}

export interface RenderedMessage {
  reply: ReplyQuote | null;
  html: string;
  emojiOnly: boolean;
  /** Links outside code that get embeds: the server's rules (see lib/links.ts), less any in a spoiler. */
  urls: string[];
  /**
   * The links anyone can see without revealing a spoiler, as the server writes them. Only these
   * keep embeds, so no embed gives a spoiler away (visibleEmbeds).
   */
  visibleLinks: ReadonlySet<string>;
  /** The text is a single link and nothing else: a media embed can stand in for it. */
  linkOnly: boolean;
  mentionsMe: boolean;
  /** The message is this sticker: its text after any reply quote is exactly `<sticker:ID>` (lib/stickers.ts). */
  sticker: string | null;
}

/** Splits off a reply quote. A ping names the author with @; without one, only a known member counts. */
export function parseReply(content: string, memberNames?: Set<string>): { reply: ReplyQuote | null; body: string } {
  const newline = content.indexOf("\n");
  if (newline < 0) return { reply: null, body: content };
  const match = content.slice(0, newline).match(REPLY_LINE);
  if (!match) return { reply: null, body: content };
  const [, at, author, text] = match;
  if (!at && !memberNames?.has(author)) return { reply: null, body: content };
  // Plain text: a quote from an older app may still hold marks, or a spoiler.
  return { reply: { author, text: plainTextOf(text), ping: !!at }, body: content.slice(newline + 1) };
}

/** A message flattened to one line of plain text and shortened, for a reply quote or a preview. Spoilers stay hidden. */
export function snippetOf(content: string, max = REPLY_SNIPPET_LENGTH): string {
  const sticker = stickerLabel(content);
  if (sticker) return sticker;
  const flat = plainTextOf(content).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A word joiner after "@" keeps a quoted mention from mentioning anyone again. */
const DEFUSE = "@\u2060";

/** A snippet as the reply line carries it: escaped where it would read as formatting, so the quote shows it as it was. */
function quotable(snippet: string): string {
  return plainTextOf(snippet) === snippet ? snippet : snippet.replace(/[\\`*_~|[\]<>#-]/g, "\\$&");
}

/**
 * The text sent for a reply to `original` by `author`: a one-line quote, then the reply. The
 * quote is plain text (spoilers stay hidden), and its own mentions are defused, so replying to
 * "@everyone ..." doesn't ping everyone again; only `ping` names the author.
 */
export function composeReply(author: string, original: string, body: string, ping: boolean, memberNames?: Set<string>): string {
  const quoted = quotable(snippetOf(parseReply(original, memberNames).body)).replace(/@(?=[A-Za-z0-9_-])/g, DEFUSE) || "Attachment";
  return `> ${ping ? "@" : ""}${author}: ${quoted}\n${body}`;
}

/**
 * Marks pills that mention you (directly, @everyone or @here) so they take the mention color. A
 * pill showing a nickname names its username in `data-username`.
 */
function markSelfMentions(html: string, selfUsername: string | undefined): string {
  const names = new Set(["everyone", "here", ...(selfUsername ? [selfUsername] : [])].map((n) => n.toLowerCase()));
  return html.replace(
    /<span class="mention"( data-username="([A-Za-z0-9_-]+)")?>@([^<]*)<\/span>/g,
    (pill: string, attr: string | undefined, username: string | undefined, shown: string) => (
      names.has((username ?? shown).toLowerCase()) ? `<span class="mention"${attr ?? ""} data-self="">@${shown}</span>` : pill
    ),
  );
}

// ── Drawing the parsed text ──

interface Drawing {
  ctx: RenderContext;
  /** Spoilers so far: each is numbered in its message, so a revealed one stays revealed. */
  spoilers: number;
  visibleLinks: Set<string>;
}

function drawInline(nodes: Inline[], d: Drawing, hidden = false): string {
  return nodes.map((node) => {
    switch (node.type) {
      case "text":
        if (!hidden) {
          for (const link of findLinks(node.text)) if (!link.suppressed) d.visibleLinks.add(link.url);
        }
        return renderMessageContent(node.text, d.ctx.customEmojis, d.ctx.apiBase, d.ctx.memberNames, d.ctx.nicknames);
      case "code":
        return `<code class="msg-code">${escapeHtml(node.text)}</code>`;
      case "strong":
      case "em":
      case "u":
      case "s":
        return `<${node.type}>${drawInline(node.children, d, hidden)}</${node.type}>`;
      case "spoiler":
        // Hidden until revealed (formatting/spoilers.ts); a button until then.
        return `<span class="msg-spoiler" data-spoiler="${d.spoilers++}" role="button" tabindex="0" aria-label="Spoiler" aria-expanded="false">${drawInline(node.children, d, true)}</span>`;
      case "link":
        // As the server reads it, the address may have lost trailing punctuation.
        if (!hidden && node.embed) d.visibleLinks.add(node.source).add(trimLink(node.source));
        return `<a class="msg-link" href="${escapeHtml(node.href)}" data-masked-link="">${drawInline(node.children, d, hidden)}</a>`;
    }
  }).join("");
}

function drawList(list: ListBlock, d: Drawing): string {
  const items = list.items.map((item) => `<li>${drawInline(item.children, d)}${item.lists.map((nested) => drawList(nested, d)).join("")}</li>`).join("");
  if (!list.ordered) return `<ul class="msg-list">${items}</ul>`;
  // Wider numbers get more room, so their marks stay inside the text column.
  const digits = Math.min(String(list.start + list.items.length - 1).length, 4);
  return `<ol class="msg-list" start="${list.start}" data-digits="${digits}">${items}</ol>`;
}

function drawBlocks(blocks: Block[], d: Drawing): string {
  return blocks.map((block) => {
    switch (block.type) {
      case "paragraph":
        return drawInline(block.children, d);
      case "heading":
        return `<h${block.level} class="msg-h${block.level}">${drawInline(block.children, d)}</h${block.level}>`;
      case "subtext":
        return `<small class="msg-subtext">${drawInline(block.children, d)}</small>`;
      case "list":
        return drawList(block, d);
      case "quote":
        return `<blockquote class="msg-quote">${drawBlocks(block.children, d)}</blockquote>`;
      case "code": {
        const lang = block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : "";
        return `<pre class="msg-codeblock"${lang}><code>${escapeHtml(block.text)}</code></pre>`;
      }
    }
  }).join("");
}

/** Custom emoji the formatting must keep whole, as the text renderer will draw them. */
function markupContext(ctx: RenderContext): MarkupContext {
  return { isCustomEmoji: (name) => ctx.customEmojis.some((e) => e.name === name) };
}

function isLinkOnly(body: string): boolean {
  const text = body.trim();
  const links = findLinks(text);
  return links.length === 1 && links[0].url === text;
}

/** A reply quote's snippet with the mentions of those who have nicknames shown by them (the quote's are defused). */
function nicknamedSnippet(text: string, nicknames: ReadonlyMap<string, string> | undefined): string | undefined {
  if (!nicknames?.size) return undefined;
  const shown = text.replace(/@\u2060?([A-Za-z0-9_-]+)/g, (mention, username: string) => {
    const nickname = nicknames.get(username);
    return nickname ? `@${nickname}` : mention;
  });
  return shown === text ? undefined : shown;
}

export function renderMessage(content: string, ctx: RenderContext): RenderedMessage {
  const parsed = parseReply(content, ctx.memberNames);
  const { body } = parsed;
  const shown = parsed.reply && nicknamedSnippet(parsed.reply.text, ctx.nicknames);
  const reply = parsed.reply && shown ? { ...parsed.reply, shown } : parsed.reply;
  const d: Drawing = { ctx, spoilers: 0, visibleLinks: new Set() };
  // Attachment-only messages carry a single space (sendMessage): no empty line for it.
  const html = content.trim() ? markSelfMentions(drawBlocks(parseMarkup(body, markupContext(ctx)), d), ctx.selfUsername) : "";
  return {
    reply,
    html,
    emojiOnly: isEmojiOnly(body, ctx.customEmojis),
    urls: embedLinks(body.replace(FENCE, " ").replace(INLINE_CODE, " ")).filter((url) => d.visibleLinks.has(url)),
    visibleLinks: d.visibleLinks,
    linkOnly: isLinkOnly(body),
    // The quote's text doesn't count; a reply that pings you does.
    mentionsMe: !!ctx.selfUsername && (isUserMentioned(body, ctx.selfUsername)
      || (!!reply?.ping && reply.author.toLowerCase() === ctx.selfUsername.toLowerCase())),
    sticker: stickerIdOf(body),
  };
}

const rendered = new WeakMap<object, { content: string; ctx: RenderContext; result: RenderedMessage }>();

/** The same nicknames, by value (none and an empty map alike). */
function sameNicknames(a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined): boolean {
  if (a === b) return true;
  if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
  for (const [username, nickname] of a ?? []) if (b?.get(username) !== nickname) return false;
  return true;
}

/** Whether two contexts render alike: the same emoji list, names and nicknames, by value. */
function sameContext(a: RenderContext, b: RenderContext): boolean {
  if (a.customEmojis !== b.customEmojis || a.apiBase !== b.apiBase || a.selfUsername !== b.selfUsername) return false;
  if (!sameNicknames(a.nicknames, b.nicknames)) return false;
  if (a.memberNames === b.memberNames) return true;
  if (a.memberNames.size !== b.memberNames.size) return false;
  for (const name of a.memberNames) if (!b.memberNames.has(name)) return false;
  return true;
}

/** Each context made, by the one rendering went by: an equal one made earlier, or itself. */
const canonical = new WeakMap<RenderContext, RenderContext>();
/** The last few contexts rendering went by, newest first. */
const recentContexts: RenderContext[] = [];

/**
 * The context to render by: a list mounted again, or a DM switched back to, makes a new context
 * object with the same values, and is then the same as far as rendering goes. Compared once per
 * context object, not once per message.
 */
function contextFor(ctx: RenderContext): RenderContext {
  let known = canonical.get(ctx);
  if (!known) {
    known = recentContexts.find((c) => sameContext(c, ctx)) ?? ctx;
    if (known === ctx) {
      recentContexts.unshift(ctx);
      if (recentContexts.length > 8) recentContexts.pop();
    }
    canonical.set(ctx, known);
  }
  return known;
}

/**
 * renderMessage, remembered for each message object: a list that grows by one message, or loads a
 * page of older ones, renders only the new ones. The same text with the same context (equal by
 * value) gives back the very same object, so rows memoized on it stay put. Stores replace a
 * message object when it changes (an edit), which renders it again.
 */
export function renderMessageCached(message: object, content: string, given: RenderContext): RenderedMessage {
  const ctx = contextFor(given);
  const hit = rendered.get(message);
  if (hit && hit.content === content && hit.ctx === ctx) return hit.result;
  const result = renderMessage(content, ctx);
  rendered.set(message, { content, ctx, result });
  return result;
}

const shownEmbeds = new WeakMap<Embed[], { body: RenderedMessage; embeds: Embed[] }>();

/**
 * The server's embeds for a message, less any for a link nobody can see without revealing a
 * spoiler (or one the text shows as code). The same array while nothing is left out, and the
 * same filtered one for the same message, so the embeds' memo holds.
 */
export function visibleEmbeds(embeds: Embed[] | undefined, body: RenderedMessage): Embed[] | undefined {
  if (!embeds) return embeds;
  const hit = shownEmbeds.get(embeds);
  if (hit?.body === body) return hit.embeds;
  const kept = embeds.filter((embed) => body.visibleLinks.has(embed.url));
  const result = kept.length === embeds.length ? embeds : kept;
  shownEmbeds.set(embeds, { body, embeds: result });
  return result;
}
