import { describe, expect, it } from "vitest";
import { isUserMentioned } from "@/lib/mention.js";
import { composeReply, parseReply, renderMessage, renderMessageCached, snippetOf } from "../renderMessage.js";
import { findTrigger, emojiSuggestions } from "../autocomplete.js";
import { monthGrid } from "../SearchDatePicker.js";
import { formatReactors } from "../Reactions.js";
import { messageMenuEntries, shortcutFor, type MessageCapabilities } from "../messageActions.js";

const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["noah", "tim"]), selfUsername: "noah" };

describe("renderMessage", () => {
  it("renders fenced code literally, without mentions or emoji", () => {
    const { html } = renderMessage("look:\n```sh\n@tim <b>hi</b>\n```\ndone", ctx);
    expect(html).toContain('<pre class="msg-codeblock" data-lang="sh"><code>@tim &lt;b&gt;hi&lt;/b&gt;</code></pre>');
    expect(html).not.toContain('class="mention"');
    expect(html).toContain("done");
  });

  it("renders inline code in mono and leaves the rest to the normal renderer", () => {
    const { html } = renderMessage("run `--reset` @tim", ctx);
    expect(html).toContain('<code class="msg-code">--reset</code>');
    expect(html).toContain('<span class="mention">@tim</span>');
  });

  it("marks mentions of you (and @everyone) for the mention color", () => {
    const { html, mentionsMe } = renderMessage("@noah and @everyone and @tim", ctx);
    expect(html).toContain('<span class="mention" data-self="">@noah</span>');
    expect(html).toContain('<span class="mention" data-self="">@everyone</span>');
    expect(html).toContain('<span class="mention">@tim</span>');
    expect(mentionsMe).toBe(true);
    expect(renderMessage("@here", ctx).mentionsMe).toBe(true);
    expect(renderMessage("@noahx and a@noah", ctx).mentionsMe).toBe(false);
  });

  it("renders quote lines as a quote", () => {
    expect(renderMessage("> said this\nreply", ctx).html).toContain('<blockquote class="msg-quote">said this</blockquote>');
  });

  it("draws nothing for the blank text of an attachment-only message", () => {
    expect(renderMessage(" ", ctx).html).toBe("");
  });

  it("collects links outside code only", () => {
    expect(renderMessage("https://a.dev `https://b.dev`", ctx).urls).toEqual(["https://a.dev"]);
    expect(renderMessage("<https://a.dev> https://b.dev.", ctx).urls).toEqual(["https://b.dev"]);
  });

  it("knows when the text is just a link", () => {
    expect(renderMessage("https://tenor.com/view/x", ctx).linkOnly).toBe(true);
    expect(renderMessage("  https://tenor.com/view/x \n", ctx).linkOnly).toBe(true);
    expect(renderMessage("look https://tenor.com/view/x", ctx).linkOnly).toBe(false);
    expect(renderMessage("<https://tenor.com/view/x>", ctx).linkOnly).toBe(false);
    expect(renderMessage("https://tenor.com/view/x.", ctx).linkOnly).toBe(false);
  });

  it("renders a message again only when its text or context changes", () => {
    const message = {};
    const first = renderMessageCached(message, "hi", ctx);
    expect(renderMessageCached(message, "hi", ctx)).toBe(first);
    // A DM's text arrives decrypted later, on the same message.
    expect(renderMessageCached(message, "decrypted", ctx).html).toContain("decrypted");
  });

  it("takes a context made again with the same values as the same one (a list mounted again, a DM switched back to)", () => {
    const message = {};
    const first = renderMessageCached(message, "hey @tim", ctx);
    const again = { ...ctx, memberNames: new Set(["tim", "noah"]) };
    expect(renderMessageCached(message, "hey @tim", again)).toBe(first);
    // Other names, or other emoji, render anew.
    const others = { ...ctx, memberNames: new Set(["noah"]) };
    expect(renderMessageCached(message, "hey @tim", others)).not.toBe(first);
    expect(renderMessageCached(message, "hey @tim", { ...ctx, customEmojis: [] })).not.toBe(first);
  });
});

describe("replies", () => {
  it("round-trips: compose, then parse back the author, snippet and body", () => {
    const text = composeReply("tim", "first line\nsecond line", "sounds good", true, ctx.memberNames);
    expect(text).toBe("> @tim: first line second line\nsounds good");
    const { reply, body } = parseReply(text, ctx.memberNames);
    expect(reply).toEqual({ author: "tim", text: "first line second line", ping: true });
    expect(body).toBe("sounds good");
  });

  it("defuses mentions inside the quote, so only the ping counts", () => {
    const text = composeReply("tim", "@everyone game night", "ok", false, ctx.memberNames);
    expect(isUserMentioned(text, "noah")).toBe(false);
    expect(renderMessage(text, ctx).reply?.ping).toBe(false);
  });

  it("counts a reply that pings you as a mention", () => {
    expect(renderMessage(composeReply("noah", "hello", "hi back", true), ctx).mentionsMe).toBe(true);
  });

  it("only takes an un-pinged quote as a reply when the name is a member", () => {
    expect(parseReply("> Note: something\nbody", ctx.memberNames).reply).toBeNull();
    expect(parseReply("> tim: something\nbody", ctx.memberNames).reply?.author).toBe("tim");
  });

  it("shortens snippets", () => {
    expect(snippetOf("a".repeat(200), 10)).toBe(`${"a".repeat(9)}…`);
  });
});

describe("autocomplete", () => {
  it("finds @mentions and :emoji before the caret", () => {
    expect(findTrigger("hi @ma")).toEqual({ kind: "mention", query: "ma", start: 3 });
    expect(findTrigger("nice :fi")).toEqual({ kind: "emoji", query: "fi", start: 5 });
    expect(findTrigger("note: x")).toBeNull();
    expect(findTrigger("a :f")).toBeNull();
    expect(findTrigger("a@b")).toBeNull();
  });

  it("ranks exact emoji shortcodes first", () => {
    expect(emojiSuggestions("fire", [])[0].shortcode).toBe(":fire:");
  });
});

describe("small helpers", () => {
  it("lays a month out in Monday-first weeks", () => {
    const weeks = monthGrid(2026, 11); // December 2026 starts on a Tuesday
    expect(weeks[0]).toEqual([null, 1, 2, 3, 4, 5, 6]);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
  });

  it("names reactors", () => {
    expect(formatReactors(["a"])).toBe("a");
    expect(formatReactors(["a", "b"])).toBe("a and b");
    expect(formatReactors(["a", "b", "c", "d"])).toBe("a, b and 2 others");
  });

  it("builds the message menu in groups, danger last", () => {
    const noop = () => {};
    const labels = (caps: MessageCapabilities) => messageMenuEntries(caps, { react: noop, reply: noop, edit: noop, copyText: noop, remove: noop })
      .map((e) => ("label" in e ? e.label : "type" in e ? e.type : ""));
    expect(labels({ canReact: true, canReply: true, canEdit: true, canDelete: true, hasText: true, link: "https://a.dev" }))
      .toEqual(["Add reaction", "Reply", "Edit message", "separator", "Copy text", "Copy link", "Open link", "separator", "Delete message"]);
    // Someone else's message: no editing or deleting.
    expect(labels({ canReact: true, canReply: true, canEdit: false, canDelete: false, hasText: true }))
      .toEqual(["Add reaction", "Reply", "separator", "Copy text"]);
  });

  it("maps keys on a focused message to actions", () => {
    const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) =>
      ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
    expect(shortcutFor(key("r"), true)).toBe("reply");
    expect(shortcutFor(key("e"), true)).toBe("edit");
    expect(shortcutFor(key("+"), true)).toBe("react");
    expect(shortcutFor(key("Backspace"), true)).toBe("delete");
    expect(shortcutFor(key("c", { metaKey: true }), true)).toBe("copy");
    expect(shortcutFor(key("c", { ctrlKey: true }), true)).toBeNull();
    expect(shortcutFor(key("x"), true)).toBeNull();
    expect(shortcutFor(key("r", { metaKey: true }), true)).toBeNull();
  });
});
