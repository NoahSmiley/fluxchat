import { describe, it, expect } from "vitest";
import type { Message, Thread } from "@/types/shared.js";
import { parseReply } from "@/components/chat/renderMessage.js";
import { findReplyTarget, NUDGE_REPLIES, NUDGE_WINDOW_MS, threadNudges } from "@/components/chat/threads/nudge.js";

const NOW = Date.parse("2026-12-07T20:00:00Z");
const MIN = 60_000;
const USERS: Record<string, string> = { maya: "u-maya", tim: "u-tim", noah: "u-noah", jordan: "u-jordan" };

let n = 0;
/** A message from `who`, `ago` ms before NOW. */
const msg = (who: string, content: string, ago: number, extra: Partial<Message> = {}): Message => ({
  id: `m${++n}`, channelId: "general", senderId: USERS[who], content, createdAt: new Date(NOW - ago).toISOString(), ...extra,
});
/** A reply to `to` (by `author`), as the composer sends one. */
const reply = (who: string, author: string, to: string, body: string, ago: number) => msg(who, `> @${author}: ${to}\n${body}`, ago);

const nudges = (messages: Message[], now = NOW) => threadNudges(
  messages,
  (m) => parseReply(m.content).reply,
  (username) => USERS[username],
  now,
);

describe("Continue in a thread: which messages offer it", () => {
  const question = "new map pool drops tomorrow. which ones are we banning?";

  it("is a message that took three replies within the hour and has no thread", () => {
    expect(NUDGE_REPLIES).toBe(3);
    expect(NUDGE_WINDOW_MS).toBe(60 * MIN);
    const asked = msg("maya", question, 30 * MIN);
    const messages = [
      msg("tim", "unrelated", 40 * MIN),
      asked,
      reply("tim", "maya", question, "breeze, every time", 20 * MIN),
      msg("jordan", "brb", 15 * MIN),
      reply("jordan", "maya", question, "icebox", 10 * MIN),
      reply("noah", "maya", question, "keep lotus", 5 * MIN),
    ];
    expect([...nudges(messages)]).toEqual([asked.id]);
  });

  it("isn't a message with two replies, or with three of which one is older than the hour", () => {
    const asked = msg("maya", question, 2 * 60 * MIN);
    const two = [asked, reply("tim", "maya", question, "a", 20 * MIN), reply("jordan", "maya", question, "b", 10 * MIN)];
    expect(nudges(two).size).toBe(0);
    const late = [...two.slice(0, 1), reply("noah", "maya", question, "c", 61 * MIN), ...two.slice(1)];
    expect(nudges(late).size).toBe(0);
    // The same three, an hour on: the conversation went quiet.
    const three = [asked, reply("noah", "maya", question, "c", 30 * MIN), ...two.slice(1)];
    expect(nudges(three).size).toBe(1);
    expect(nudges(three, NOW + 31 * MIN).size).toBe(0);
  });

  it("isn't a message that already has a thread (its card is under it), and replies to different messages don't add up", () => {
    const thread = { id: "t1" } as Thread;
    const asked = msg("maya", question, 30 * MIN, { thread });
    expect(nudges([asked, ...[1, 2, 3].map((i) => reply("tim", "maya", question, `${i}`, i * MIN))]).size).toBe(0);

    const one = msg("maya", "first question", 30 * MIN);
    const other = msg("maya", "second question", 29 * MIN);
    expect(nudges([
      one, other,
      reply("tim", "maya", "first question", "a", 20 * MIN),
      reply("jordan", "maya", "second question", "b", 10 * MIN),
      reply("noah", "maya", "first question", "c", 5 * MIN),
    ]).size).toBe(0);
  });
});

describe("findReplyTarget", () => {
  it("finds the latest message before the reply, by the quote's author, that starts as the quote does", () => {
    const older = msg("maya", "ranked tonight?", 50 * MIN);
    const byTim = msg("tim", "ranked tonight? sure", 45 * MIN);
    const latest = msg("maya", "ranked tonight? starting at 9", 40 * MIN);
    const answer = reply("noah", "maya", "ranked tonight?", "in", 30 * MIN);
    const messages = [older, byTim, latest, answer];
    expect(findReplyTarget(messages, 3, parseReply(answer.content).reply!, USERS.maya)?.id).toBe(latest.id);
    // Quotes defuse mentions with a word joiner and cut long text short; the original has neither.
    const mention = msg("maya", "@noah can you look at the stream stutter when two people go live", 20 * MIN);
    const quoted = msg("tim", "> @maya: @⁠noah can you look at the stream stutter when two people go…\nyes", 10 * MIN);
    expect(findReplyTarget([mention, quoted], 1, parseReply(quoted.content).reply!, USERS.maya)?.id).toBe(mention.id);
  });
});
