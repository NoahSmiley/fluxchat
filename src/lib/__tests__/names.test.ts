import { describe, expect, it } from "vitest";
import type { MemberWithUser } from "@/types/shared.js";
import { checkNickname, displayName, namesById, nicknamesByUsername } from "../names.js";
import { renderMessage } from "@/components/chat/renderMessage.js";

const member = (userId: string, username: string, nickname?: string | null): MemberWithUser =>
  ({ userId, serverId: "s1", role: "member", joinedAt: "", username, image: null, bannerCss: null, nickname });

describe("what a server calls someone", () => {
  it("is their nickname there, else their username", () => {
    expect(displayName(member("u1", "tim", "Tim the Builder"))).toBe("Tim the Builder");
    expect(displayName(member("u1", "tim", null))).toBe("tim");
    expect(displayName(member("u1", "tim"))).toBe("tim");
  });

  it("is worked out once per members list, by id and by username", () => {
    const members = [member("u1", "tim", "Timbo"), member("u2", "maya")];
    expect(namesById(members)).toEqual(new Map([["u1", "Timbo"], ["u2", "maya"]]));
    expect(namesById(members)).toBe(namesById(members));
    // Only those with one: a message's @maya stays @maya.
    expect(nicknamesByUsername(members)).toEqual(new Map([["tim", "Timbo"]]));
    expect(nicknamesByUsername([...members])).not.toBe(nicknamesByUsername(members));
  });
});

describe("a nickname as the server keeps it", () => {
  it("is trimmed, and empty clears it", () => {
    expect(checkNickname("  Captain  ")).toEqual({ nickname: "Captain" });
    expect(checkNickname("")).toEqual({ nickname: null });
    expect(checkNickname("   ")).toEqual({ nickname: null });
  });

  it("is 1 to 32 characters, counted as characters", () => {
    expect(checkNickname("é".repeat(32))).toEqual({ nickname: "é".repeat(32) });
    expect(checkNickname("x".repeat(33))).toEqual({ error: "Nickname must be at most 32 characters" });
    // An emoji is one character, though two UTF-16 units.
    expect(checkNickname("\u{1F680}".repeat(32))).toEqual({ nickname: "\u{1F680}".repeat(32) });
  });

  it("refuses control characters, direction overrides and names that draw nothing", () => {
    for (const bad of ["two\nlines", "tab\there", "\u001b[31m", "evil\u202Etxt", "a\u2066b"]) {
      expect(checkNickname(bad)).toEqual({ error: "Nickname can't contain control characters" });
    }
    expect(checkNickname("\u200B\u200B")).toEqual({ error: "Nickname must have a visible character" });
    expect(checkNickname("a\u200Bb")).toEqual({ nickname: "a\u200Bb" });
  });
});

describe("mentions of someone with a nickname", () => {
  const ctx = {
    customEmojis: [], apiBase: "/api", memberNames: new Set(["noah", "tim", "maya"]), selfUsername: "noah",
    nicknames: new Map([["tim", "Tim the Builder"], ["noah", "Captain <Noah>"]]),
  };

  it("show the nickname, keeping the username they mention", () => {
    const { html } = renderMessage("@tim and @maya", ctx);
    expect(html).toContain('<span class="mention" data-username="tim">@Tim the Builder</span>');
    expect(html).toContain('<span class="mention">@maya</span>');
  });

  it("still mark a mention of you, shown by your nickname, escaped", () => {
    const { html, mentionsMe } = renderMessage("hey @noah", ctx);
    expect(html).toContain('<span class="mention" data-username="noah" data-self="">@Captain &lt;Noah&gt;</span>');
    expect(mentionsMe).toBe(true);
  });

  it("show by nickname in a reply's quote, which still names the username", () => {
    const { reply } = renderMessage("> @tim: ask @maya and @\u2060noah\nsure", ctx);
    expect(reply).toMatchObject({ author: "tim", text: "ask @maya and @\u2060noah", shown: "ask @maya and @Captain <Noah>" });
    // Nothing to change: no second copy.
    expect(renderMessage("> @tim: ask @maya\nsure", ctx).reply?.shown).toBeUndefined();
  });

  it("stay usernames where there are no nicknames (direct messages)", () => {
    const { html } = renderMessage("@tim", { ...ctx, nicknames: undefined });
    expect(html).toContain('<span class="mention">@tim</span>');
  });
});
