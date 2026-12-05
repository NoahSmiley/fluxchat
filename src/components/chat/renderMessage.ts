import type { CustomEmoji } from "@/types/shared.js";
import { isEmojiOnly, renderMessageContent } from "@/lib/emoji.js";
import { embedLinks, findLinks } from "@/lib/links.js";
import { isUserMentioned } from "@/lib/mention.js";

/**
 * Message text to HTML for the chat list: everything renderMessageContent does (links, mentions,
 * emoji) plus fenced code blocks, inline code, quotes and reply quotes. Code is never parsed for
 * mentions or emoji. Plain text in, so other clients still read the raw message as Markdown.
 */

/** Replies are a quote of the original's first line: "> @noah: snippet" (or "> noah: snippet" without the ping). */
const REPLY_LINE = /^> (@?)([A-Za-z0-9_-]+): (.*)$/;
const FENCE = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const REPLY_SNIPPET_LENGTH = 120;

export interface ReplyQuote {
  author: string;
  text: string;
  /** The reply pinged the author (the quote names them with @). */
  ping: boolean;
}

export interface RenderContext {
  customEmojis: CustomEmoji[];
  apiBase: string;
  memberNames: Set<string>;
  selfUsername?: string;
}

export interface RenderedMessage {
  reply: ReplyQuote | null;
  html: string;
  emojiOnly: boolean;
  /** Links outside code that get embeds (see lib/links.ts). */
  urls: string[];
  /** The text is a single link and nothing else: a media embed can stand in for it. */
  linkOnly: boolean;
  mentionsMe: boolean;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Splits off a reply quote. A ping names the author with @; without one, only a known member counts. */
export function parseReply(content: string, memberNames?: Set<string>): { reply: ReplyQuote | null; body: string } {
  const newline = content.indexOf("\n");
  if (newline < 0) return { reply: null, body: content };
  const match = content.slice(0, newline).match(REPLY_LINE);
  if (!match) return { reply: null, body: content };
  const [, at, author, text] = match;
  if (!at && !memberNames?.has(author)) return { reply: null, body: content };
  return { reply: { author, text, ping: !!at }, body: content.slice(newline + 1) };
}

/** The first line of a message, flattened and shortened, for a reply quote or a preview. */
export function snippetOf(content: string, max = REPLY_SNIPPET_LENGTH): string {
  const flat = content.replace(/```[A-Za-z0-9_+-]*\n?/g, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A word joiner after "@" keeps a quoted mention from mentioning anyone again. */
const DEFUSE = "@\u2060";

/**
 * The text sent for a reply to `original` by `author`: a one-line quote, then the reply. The
 * quote's own mentions are defused, so replying to "@everyone ..." doesn't ping everyone again;
 * only `ping` names the author.
 */
export function composeReply(author: string, original: string, body: string, ping: boolean, memberNames?: Set<string>): string {
  const quoted = snippetOf(parseReply(original, memberNames).body).replace(/@(?=[A-Za-z0-9_-])/g, DEFUSE) || "Attachment";
  return `> ${ping ? "@" : ""}${author}: ${quoted}\n${body}`;
}

/** Marks pills that mention you (directly, @everyone or @here) so they take the mention color. */
function markSelfMentions(html: string, selfUsername: string | undefined): string {
  const names = ["everyone", "here", ...(selfUsername ? [selfUsername] : [])].map((n) => n.replace(/[^A-Za-z0-9_-]/g, ""));
  const re = new RegExp(`<span class="mention">@(${names.join("|")})</span>`, "gi");
  return html.replace(re, (_m, name: string) => `<span class="mention" data-self="">@${name}</span>`);
}

/** Inline text: code spans stay literal, everything else goes through renderMessageContent. */
function renderInline(text: string, ctx: RenderContext): string {
  let html = "";
  let position = 0;
  for (const m of text.matchAll(INLINE_CODE)) {
    html += renderMessageContent(text.slice(position, m.index), ctx.customEmojis, ctx.apiBase, ctx.memberNames);
    html += `<code class="msg-code">${escapeHtml(m[1])}</code>`;
    position = m.index + m[0].length;
  }
  return html + renderMessageContent(text.slice(position), ctx.customEmojis, ctx.apiBase, ctx.memberNames);
}

type Block = { kind: "text" | "quote"; text: string } | { kind: "code"; lang: string; text: string };

/** Fenced code first, then runs of "> " lines as quotes. */
function blocksOf(body: string): Block[] {
  const blocks: Block[] = [];
  const pushText = (text: string) => {
    const lines = text.split("\n");
    let run: { kind: "text" | "quote"; lines: string[] } | null = null;
    for (const line of lines) {
      const quoted = line.startsWith("> ") || line === ">";
      const kind = quoted ? "quote" : "text";
      const value = quoted ? line.slice(2) : line;
      if (run && run.kind === kind) run.lines.push(value);
      else {
        if (run) blocks.push({ kind: run.kind, text: run.lines.join("\n") });
        run = { kind, lines: [value] };
      }
    }
    if (run) blocks.push({ kind: run.kind, text: run.lines.join("\n") });
  };
  let position = 0;
  for (const m of body.matchAll(FENCE)) {
    if (m.index > position) pushText(body.slice(position, m.index).replace(/\n$/, ""));
    blocks.push({ kind: "code", lang: m[1], text: m[2].replace(/\n$/, "") });
    position = m.index + m[0].length;
    if (body[position] === "\n") position++;
  }
  if (position < body.length) pushText(body.slice(position));
  return blocks.filter((b) => b.kind === "code" || b.text !== "" || blocks.length === 1);
}

function renderBody(body: string, ctx: RenderContext): string {
  const html = blocksOf(body).map((block) => {
    if (block.kind === "code") {
      const lang = block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : "";
      return `<pre class="msg-codeblock"${lang}><code>${escapeHtml(block.text)}</code></pre>`;
    }
    if (block.kind === "quote") return `<blockquote class="msg-quote">${renderInline(block.text, ctx)}</blockquote>`;
    return `<span class="msg-text">${renderInline(block.text, ctx)}</span>`;
  }).join("");
  return markSelfMentions(html, ctx.selfUsername);
}

/** Links outside code. */
function urlsOf(body: string): string[] {
  return embedLinks(body.replace(FENCE, " ").replace(INLINE_CODE, " "));
}

function isLinkOnly(body: string): boolean {
  const text = body.trim();
  const links = findLinks(text);
  return links.length === 1 && !links[0].suppressed && links[0].url === text;
}

export function renderMessage(content: string, ctx: RenderContext): RenderedMessage {
  const { reply, body } = parseReply(content, ctx.memberNames);
  return {
    reply,
    html: renderBody(body, ctx),
    emojiOnly: isEmojiOnly(body, ctx.customEmojis),
    urls: urlsOf(body),
    linkOnly: isLinkOnly(body),
    // The quote's text doesn't count; a reply that pings you does.
    mentionsMe: !!ctx.selfUsername && (isUserMentioned(body, ctx.selfUsername)
      || (!!reply?.ping && reply.author.toLowerCase() === ctx.selfUsername.toLowerCase())),
  };
}

const rendered = new WeakMap<object, { content: string; ctx: RenderContext; result: RenderedMessage }>();

/**
 * renderMessage, remembered for each message object: a list that grows by one message, or loads a
 * page of older ones, renders only the new ones. The same text with the same context (pass a
 * memoized `ctx`) gives back the very same object, so rows memoized on it stay put. Stores replace
 * a message object when it changes (an edit), which renders it again.
 */
export function renderMessageCached(message: object, content: string, ctx: RenderContext): RenderedMessage {
  const hit = rendered.get(message);
  if (hit && hit.content === content && hit.ctx === ctx) return hit.result;
  const result = renderMessage(content, ctx);
  rendered.set(message, { content, ctx, result });
  return result;
}
