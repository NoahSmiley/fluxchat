import type { Message } from "@/types/shared.js";
import { snippetOf, type ReplyQuote } from "../renderMessage.js";

/** Replies to one message that make it offer "Continue in a thread"... */
export const NUDGE_REPLIES = 3;
/** ...when they all came within this long. */
export const NUDGE_WINDOW_MS = 60 * 60 * 1000;

/**
 * The message a reply quotes: the latest before `index` by the quote's author (when known) whose
 * text holds the quote's start. A reply carries a quote of the first line, not an id, so this is
 * what a click on the quote jumps to as well. `texts` keeps each candidate's flattened text across
 * calls.
 */
export function findReplyTarget(
  messages: Message[],
  index: number,
  reply: Pick<ReplyQuote, "text">,
  authorId: string | undefined,
  texts: Map<string, string> = new Map(),
): Message | null {
  // Quotes defuse mentions with a word joiner and may end cut short; the original has neither.
  const start = reply.text.replace(/⁠/g, "").replace(/…$/, "").slice(0, 40);
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (authorId && candidate.senderId !== authorId) continue;
    let text = texts.get(candidate.id);
    if (text === undefined) {
      text = snippetOf(candidate.content, Infinity);
      texts.set(candidate.id, text);
    }
    if (text.includes(start)) return candidate;
  }
  return null;
}

/**
 * The channel messages that should offer "Continue in a thread": each one that, within the last
 * hour, took at least three replies in the channel and has no thread yet. A side conversation
 * growing in replies is the one worth moving; one that has gone quiet, or a single answer, isn't.
 */
export function threadNudges(
  messages: Message[],
  replyOf: (message: Message) => Pick<ReplyQuote, "author" | "text"> | null | undefined,
  userIdOf: (username: string) => string | undefined,
  now: number,
): Set<string> {
  const since = now - NUDGE_WINDOW_MS;
  const replies = new Map<string, number>();
  const texts = new Map<string, string>();
  for (let i = messages.length - 1; i >= 0 && Date.parse(messages[i].createdAt) >= since; i--) {
    const reply = replyOf(messages[i]);
    if (!reply) continue;
    const target = findReplyTarget(messages, i, reply, userIdOf(reply.author), texts);
    if (target && !target.thread) replies.set(target.id, (replies.get(target.id) ?? 0) + 1);
  }
  return new Set([...replies].filter(([, count]) => count >= NUDGE_REPLIES).map(([id]) => id));
}
