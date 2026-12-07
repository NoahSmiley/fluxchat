import { describe, it, expect } from "vitest";
import { highlightHtml, searchTerms } from "@/components/chat/searchHighlight.js";
import { renderMessage } from "@/components/chat/renderMessage.js";

const ctx = { customEmojis: [], apiBase: "/api", memberNames: new Set(["maya"]), selfUsername: "noah" };
const hits = (html: string) => [...html.matchAll(/<mark class="msg-hit">([^<]*)<\/mark>/g)].map((m) => m[1]);

describe("searchTerms", () => {
  it("keeps the query's words as the server searches for them", () => {
    expect(searchTerms("  Stream  stutter!! don't ... ")).toEqual(["stream", "stutter", "don"]);
    expect(searchTerms("Café café")).toEqual(["cafe"]);
    expect(searchTerms("a")).toEqual(["a"]);
    expect(searchTerms(" ?! ")).toEqual([]);
  });
});

describe("highlightHtml", () => {
  it("marks the words that start with a term, whatever their case or accents", () => {
    const html = renderMessage("Two STREAMS pinned, the streamer said: café time; upstream stays, adaptive_stream too", ctx).html;
    expect(hits(highlightHtml(html, searchTerms("stream cafe")))).toEqual(["STREAMS", "streamer", "café", "stream"]);
  });

  it("leaves tags, attributes and entities alone", () => {
    const html = renderMessage("@maya see https://example.com/amp?x=1 & <quot> \"amp\" :) 😀", ctx).html;
    const marked = highlightHtml(html, searchTerms("amp maya quot"));
    expect(hits(marked)).toEqual(["maya", "amp", "quot", "amp"]);
    // Still the same markup once the marks come out.
    expect(marked.replace(/<\/?mark[^>]*>/g, "")).toBe(html);
    expect(marked).toContain('href="https://example.com/amp?x=1"');
    expect(marked).toContain("&amp; &lt;<mark");
  });

  it("changes nothing without terms", () => {
    const html = renderMessage("nothing to see", ctx).html;
    expect(highlightHtml(html, [])).toBe(html);
  });
});
