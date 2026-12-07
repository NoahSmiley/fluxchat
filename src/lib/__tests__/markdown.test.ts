import { describe, expect, it } from "vitest";
import { parseMarkup, plainTextOf } from "@/lib/markdown.js";

describe("parseMarkup", () => {
  it("reads blocks in order, and inline marks inside them", () => {
    expect(parseMarkup("# Title\nsome **bold**\n- a\n> q")).toEqual([
      { type: "heading", level: 1, children: [{ type: "text", text: "Title" }] },
      { type: "paragraph", children: [{ type: "text", text: "some " }, { type: "strong", children: [{ type: "text", text: "bold" }] }] },
      { type: "list", ordered: false, start: 1, items: [{ children: [{ type: "text", text: "a" }], lists: [] }] },
      { type: "quote", children: [{ type: "paragraph", children: [{ type: "text", text: "q" }] }] },
    ]);
  });

  it("keeps a masked link's address as typed beside where it goes", () => {
    expect(parseMarkup("[docs](https://Example.com)")).toEqual([{
      type: "paragraph",
      children: [{ type: "link", href: "https://example.com/", source: "https://Example.com", embed: true, children: [{ type: "text", text: "docs" }] }],
    }]);
    expect(parseMarkup("[docs](<https://example.com>)")[0]).toMatchObject({ children: [{ type: "link", embed: false }] });
  });

  it("splits fenced code off anywhere outside a quote, as the server does", () => {
    expect(parseMarkup("look: ```code``` then")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "look: " }] },
      { type: "code", lang: "", text: "code" },
      { type: "paragraph", children: [{ type: "text", text: " then" }] },
    ]);
    // Text after a fence that ends mid-line is text, whatever it starts with.
    expect(parseMarkup("```a``` # not a heading")[1]).toEqual({ type: "paragraph", children: [{ type: "text", text: " # not a heading" }] });
    // An unclosed fence is text.
    expect(parseMarkup("```js\nnever closed")).toEqual([{ type: "paragraph", children: [{ type: "text", text: "```js\nnever closed" }] }]);
  });

  it("limits how deep lists and marks nest", () => {
    const deep = Array.from({ length: 12 }, (_, i) => `${" ".repeat(i * 2)}- level ${i}`).join("\n");
    let depth = 0;
    for (let list = parseMarkup(deep)[0]; list?.type === "list"; list = list.items[list.items.length - 1].lists[0]) depth++;
    expect(depth).toBe(6);
    const marks = `${"**".repeat(30)}x${"**".repeat(30)}`;
    expect(plainTextOf(marks)).toContain("x");
  });

  it("reads hostile text at the longest a message can be quickly", () => {
    // Marks that never close, brackets that never match, addresses that never end: each would
    // be quadratic if every opening mark searched on its own.
    const shapes = [" _a *b ~~c ||d **e __f [g", "[", "[a](", "[a](<", "``` `` `", "- a\n  "];
    for (const shape of shapes) {
      const text = shape.repeat(Math.ceil(8000 / shape.length)).slice(0, 8000);
      const started = performance.now();
      parseMarkup(text);
      expect(performance.now() - started, JSON.stringify(shape)).toBeLessThan(200);
    }
  });
});

describe("plainTextOf", () => {
  it("drops the marks, keeps lines and list marks", () => {
    expect(plainTextOf("# Title\n-# small\n**b** *i* __u__ ~~s~~ `c`\n- one\n  - two\n3. three\n4. four\n> q\n```\ncode\n```\n>>> rest\nof it"))
      .toBe("Title\nsmall\nb i u s c\n- one\n  - two\n3. three\n4. four\nq\ncode\nrest\nof it");
  });

  it("shows a spoiler as the word Spoiler, never what it hides", () => {
    expect(plainTextOf("the killer is ||**Bob**|| and ||the butler, `in code`||")).toBe("the killer is Spoiler and Spoiler");
    expect(plainTextOf("# ||Bob||\n- ||the end||\n> ||twist||")).toBe("Spoiler\n- Spoiler\nSpoiler");
  });

  it("shows a masked link as its text, and an escaped mark as the character", () => {
    expect(plainTextOf("read [the notes](https://a.example/x) \\*now\\*")).toBe("read the notes *now*");
  });

  it("leaves text without marks as it is", () => {
    const text = "2 * 3 = 6, snake_case_name, a > b and #general";
    expect(plainTextOf(text)).toBe(text);
  });
});
