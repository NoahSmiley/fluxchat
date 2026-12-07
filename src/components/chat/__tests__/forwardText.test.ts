import { describe, it, expect } from "vitest";
import type { DMMessage } from "@/types/shared.js";
import { renderMessage } from "@/components/chat/renderMessage.js";
import { DM_FORWARD_LENGTH, dmForward, forwardText, parseForwardText, type ToldForward } from "@/components/chat/forward/forwardText.js";

const fromChannel: ToldForward = {
  authorName: "noah", place: "general", createdAt: "2026-12-06T17:41:00.000Z",
  content: "@tim @everyone the plan:\n\n> step one\n**bold** and `code`",
};

describe("a forward's text form in a DM", () => {
  it("comes back as what it forwards, by name, to the minute", () => {
    const text = forwardText({ ...fromChannel, createdAt: "2026-12-06T17:41:59.123456+00:00" });
    expect(parseForwardText(text)).toEqual(fromChannel);
    const fromDm = { authorName: "maya", createdAt: "2026-12-05T08:02:00.000Z", content: "see you there" };
    expect(parseForwardText(forwardText(fromDm))).toEqual(fromDm);
  });

  it("reads as a line and a quote in an app that doesn't know forwards, mentioning no one", () => {
    const text = forwardText(fromChannel);
    expect(text).toBe([
      "Forwarded from noah in #general, 2026-12-06 17:41 UTC:",
      "> @⁠tim @⁠everyone the plan:",
      ">",
      "> > step one",
      "> **bold** and `code`",
    ].join("\n"));
    // What 0.7.0 does with it: its own renderer, as tim, who is mentioned in the original.
    const shown = renderMessage(text, { customEmojis: [], apiBase: "", memberNames: new Set(["noah", "tim"]), selfUsername: "tim" });
    expect(shown.reply).toBeNull();
    expect(shown.mentionsMe).toBe(false);
    expect(shown.html).toContain("Forwarded from noah in #general, 2026-12-06 17:41 UTC:");
    expect(shown.html).toContain('<blockquote class="msg-quote">');
    expect(shown.html).not.toContain('class="mention"');
  });

  it("is only ever read from text in that form", () => {
    for (const text of [
      "Forwarded from noah in #general, 2026-12-06 17:41 UTC:",
      "Forwarded from noah in #general, 2026-12-06 17:41 UTC:\nnot quoted",
      "Forwarded from noah, 2026-12-06 17:41 UTC:\n> no place",
      "> @noah: a reply quote\nthe reply",
      "just text",
    ]) expect(parseForwardText(text)).toBeNull();
  });

  it("quotes at most a DM's worth of a long message", () => {
    const told = parseForwardText(forwardText({ ...fromChannel, content: "x".repeat(DM_FORWARD_LENGTH * 2) }))!;
    expect(told.content).toHaveLength(DM_FORWARD_LENGTH);
    expect(told.content.endsWith("…")).toBe(true);
  });

  it("becomes a told forward for the frame, the same object for the same text", () => {
    const message: DMMessage = { id: "d1", dmChannelId: "dm1", senderId: "u2", ciphertext: "", mlsEpoch: 1, createdAt: "" };
    const text = forwardText(fromChannel);
    const forward = dmForward(message, text)!;
    expect(forward).toMatchObject({ messageId: "d1", channelId: "dm1", content: fromChannel.content, told: { authorName: "noah", place: "general" } });
    expect(dmForward(message, text)).toBe(forward);
    expect(dmForward(message, "plain words")).toBeNull();
  });
});
