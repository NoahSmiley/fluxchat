/**
 * A forward in a direct message. A DM carries only text, sealed by the sender's app, so a forward
 * into one is text: a line saying what it is, then the original's text quoted, which an app that
 * doesn't know forwards (0.7.0) shows as just that, a line and a quote:
 *
 *   Forwarded from noah in #general, 2026-12-06 17:41 UTC:
 *   > the original's text,
 *   > line by line
 *
 * This app shows it as the frame a channel's forward has. What it says is the sender's word alone:
 * the server can't read a DM, so nothing checks it. Its mentions are defused, as a channel forward's
 * `content` is, so an app that reads it as text marks no one as mentioned.
 */

import type { DMMessage, ForwardedMessage } from "@/types/shared.js";

/** What a forward says of its original, by name: who wrote it, where, when and what. */
export interface ToldForward {
  authorName: string;
  /** The channel it was written in; absent for a direct message. */
  place?: string;
  /** RFC 3339; the text form keeps it to the minute. */
  createdAt: string;
  content: string;
}

/** The most of the original's text a DM forward quotes, well within what a DM can hold sealed. */
export const DM_FORWARD_LENGTH = 1800;

const HEADER = /^Forwarded from (.+?) in (#\S+|a direct message), (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC:$/;

const pad = (n: number) => String(n).padStart(2, "0");

/** The text a forward into a DM sends. */
export function forwardText({ authorName, place, createdAt, content }: ToldForward): string {
  const at = new Date(createdAt);
  const stamp = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`;
  const text = content.length > DM_FORWARD_LENGTH ? `${content.slice(0, DM_FORWARD_LENGTH - 1).trimEnd()}…` : content;
  const quoted = text
    .replace(/@(?=[A-Za-z0-9_-])/g, "@\u2060")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  return `Forwarded from ${authorName} in ${place ? `#${place}` : "a direct message"}, ${stamp} UTC:\n${quoted}`;
}

/** What a DM's text says it forwards, if it is a forward's text form; null for any other text. */
export function parseForwardText(text: string): ToldForward | null {
  const newline = text.indexOf("\n");
  if (newline < 0) return null;
  const header = text.slice(0, newline).match(HEADER);
  const lines = text.slice(newline + 1).split("\n");
  if (!header || !lines.every((line) => line === ">" || line.startsWith("> "))) return null;
  const [, authorName, where, day, time] = header;
  return {
    authorName,
    ...(where !== "a direct message" && { place: where.slice(1) }),
    createdAt: `${day}T${time}:00.000Z`,
    content: lines.map((line) => line.slice(2)).join("\n").replace(/@\u2060/g, "@"),
  };
}

const dmForwards = new WeakMap<DMMessage, { text: string; forward: ForwardedMessage | null }>();

/**
 * A DM shown as the forward its text says it is, as the frame takes it: told, by name, since only
 * the sender says so. One object per message and text, so rows memoized on it stay put.
 */
export function dmForward(message: DMMessage, text: string): ForwardedMessage | null {
  const known = dmForwards.get(message);
  if (known?.text === text) return known.forward;
  const told = parseForwardText(text);
  const forward = told && {
    messageId: message.id,
    channelId: message.dmChannelId,
    authorId: message.senderId,
    content: told.content,
    createdAt: told.createdAt,
    told: { authorName: told.authorName, ...(told.place && { place: told.place }) },
  };
  dmForwards.set(message, { text, forward });
  return forward;
}
