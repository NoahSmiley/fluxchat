import { describe, it, expect } from "vitest";
import { MAX_EMBEDS, embedLinks, findLinks } from "../links.js";

// The same cases as the server's embeds::urls tests: both sides must pick the same links.
describe("embedLinks", () => {
  it("finds links in prose", () => {
    expect(embedLinks("look https://a.example/x and http://b.example/y?z=1#f")).toEqual(["https://a.example/x", "http://b.example/y?z=1#f"]);
  });

  it("trims punctuation and unbalanced brackets", () => {
    expect(embedLinks("see https://a.example/x.")).toEqual(["https://a.example/x"]);
    expect(embedLinks("(see https://a.example/x)")).toEqual(["https://a.example/x"]);
    expect(embedLinks("https://en.wikipedia.org/wiki/Rust_(programming_language)!"))
      .toEqual(["https://en.wikipedia.org/wiki/Rust_(programming_language)"]);
    expect(embedLinks("\"https://a.example/q?x=1\",")).toEqual(["https://a.example/q?x=1"]);
  });

  it("does not embed <url>", () => {
    expect(embedLinks("<https://a.example/x>")).toEqual([]);
    expect(embedLinks("<https://a.example/x> but https://b.example/y")).toEqual(["https://b.example/y"]);
    expect(embedLinks("<https://a.example/x")).toEqual(["https://a.example/x"]);
  });

  it("takes each link once, at most five", () => {
    expect(embedLinks("https://a.example https://a.example")).toEqual(["https://a.example"]);
    const many = Array.from({ length: 8 }, (_, i) => `https://site${i}.example`).join(" ");
    expect(embedLinks(many)).toHaveLength(MAX_EMBEDS);
  });

  it("ignores what isn't a web link", () => {
    expect(embedLinks("https:// nothing")).toEqual([]);
    expect(embedLinks("ftp://a.example/file")).toEqual([]);
    expect(embedLinks("javascript:alert(1)")).toEqual([]);
  });
});

describe("findLinks", () => {
  it("reports where each link is and whether it was suppressed", () => {
    expect(findLinks("a <https://x.example/p> b https://y.example.")).toEqual([
      { url: "https://x.example/p", start: 3, end: 22, suppressed: true },
      { url: "https://y.example", start: 26, end: 43, suppressed: false },
    ]);
  });
});
