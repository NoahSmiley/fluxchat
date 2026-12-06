import { existsSync, readdirSync } from "fs";
import { resolve } from "path";
import { describe, it, expect } from "vitest";
import { emojiData, getEmojiLabel, renderEmoji, renderMessageContent, isEmojiOnly } from "@/lib/emoji.js";
import { TWEMOJI_FILES } from "@/lib/twemojiFiles.js";
import { buildSections, searchSections } from "@/components/emojiPickerData.js";
import type { CustomEmoji } from "@/types/shared.js";

const PUBLIC = resolve(__dirname, "../../../public");

/** The src of every <img> in some HTML. */
const sources = (html: string) => [...html.matchAll(/<img [^>]*src="([^"]*)"/g)].map((m) => m[1]);

function makeCustomEmoji(name: string): CustomEmoji {
  return {
    id: `emoji-${name}`,
    serverId: "server1",
    name,
    attachmentId: `att-${name}`,
    filename: `${name}.png`,
    uploaderId: "user1",
    uploaderUsername: "alice",
    uploaderImage: null,
    createdAt: "2025-01-01T00:00:00Z",
  };
}

const API_BASE = "http://localhost:3001/api";
const fire = makeCustomEmoji("fire");

describe("reactions", () => {
  it("labels a native emoji by its id, anything else as it is", () => {
    expect(getEmojiLabel("\u{1F600}")).toBe(":grinning:");
    expect(getEmojiLabel(":wave:")).toBe(":wave:");
    expect(getEmojiLabel("A")).toBe("A");
  });

  it("renders a custom emoji as an image, and an unknown one as its text", () => {
    const html = renderEmoji(":fire:", [fire], API_BASE);
    expect(html).toContain(`src="${API_BASE}/files/att-fire/fire.png"`);
    expect(html).toContain('class="custom-emoji"');
    expect(html).toContain('alt=":fire:"');
    expect(renderEmoji(":unknown:", [], API_BASE)).toBe(":unknown:");
  });
});

describe("isEmojiOnly", () => {
  it("is true for one to ten emoji, standard or known custom, and nothing else", () => {
    expect(isEmojiOnly("\u{1F600}\u{1F601}\u{1F602}", [])).toBe(true);
    expect(isEmojiOnly(":fire:", [fire])).toBe(true);
    expect(isEmojiOnly(Array(11).fill("\u{1F600}").join(""), [])).toBe(false);
    expect(isEmojiOnly("hello \u{1F600}", [])).toBe(false);
    expect(isEmojiOnly(":unknown:", [])).toBe(false);
    expect(isEmojiOnly("   ", [])).toBe(false);
  });

  it("counts only emoji drawn as images, so a large one is never text", () => {
    expect(isEmojiOnly("🫨 🪿 👍🏽 ❤️‍🔥 #️⃣ 🇯🇵", [])).toBe(true);
    // Emoji 16.0, newer than the bundled Twemoji: it stays text, at text size.
    expect(isEmojiOnly("🫩", [])).toBe(false);
    expect(isEmojiOnly("🫨🫩", [])).toBe(false);
  });
});

describe("standard emoji images", () => {
  it("are the app's own files, never the network", () => {
    const html = renderMessageContent("ok 🔥🫶🏼 🇧🇷 ❤️ 1️⃣", [], API_BASE);
    expect(sources(html)).toEqual(["/emoji/1f525.svg", "/emoji/1faf6-1f3fc.svg", "/emoji/1f1e7-1f1f7.svg", "/emoji/2764.svg", "/emoji/31-20e3.svg"]);
    for (const src of sources(html)) expect(existsSync(`${PUBLIC}${src}`), src).toBe(true);
  });

  it("include Emoji 15.0, the picker's version", () => {
    for (const emoji of ["🫨", "🩷", "🪿", "🫎", "🪼", "🫸🏽"]) expect(sources(renderEmoji(emoji, [], API_BASE))).toHaveLength(1);
  });

  it("leave an emoji the app has no image for as text", () => {
    expect(renderEmoji("🫩", [], API_BASE)).toBe("🫩");
  });

  it("are listed exactly as public/emoji has them", () => {
    const files = readdirSync(`${PUBLIC}/emoji`).map((f) => f.replace(/\.svg$/, "")).sort();
    expect(TWEMOJI_FILES.split(" ").sort()).toEqual(files);
    expect(files).toHaveLength(3720);
  });

  it("each draw the text they stand for", () => {
    for (const id of TWEMOJI_FILES.split(" ")) {
      const text = id.split("-").map((cp) => String.fromCodePoint(parseInt(cp, 16))).join("");
      // ©, ®, ™ and ♟ are text unless asked for as emoji (U+FE0F).
      const html = sources(renderEmoji(text, [], API_BASE)).length ? renderEmoji(text, [], API_BASE) : renderEmoji(`${text}\uFE0F`, [], API_BASE);
      expect(sources(html), id).toHaveLength(1);
    }
  });
});

describe("the picker", () => {
  const sections = () => buildSections({ customEmojis: [], standardFavorites: new Set(), customFavoriteIds: new Set(), recents: [], selfId: undefined });

  it("offers only emoji drawn as one bundled image", () => {
    const cells = sections().flatMap((s) => s.cells);
    for (const cell of cells) expect(sources(renderEmoji(cell.value, [], API_BASE)), cell.shortcode).toHaveLength(1);
    // Of emoji-mart's 1,870, only the eye in a speech bubble is left out: Twemoji splits it in two.
    expect(Object.keys(emojiData.emojis).length - cells.length).toBe(1);
    expect(cells.some((c) => c.shortcode === ":eye-in-speech-bubble:")).toBe(false);
  });

  it("finds nothing for a search nothing matches, in one empty section", () => {
    expect(searchSections("zzzqx", [])).toEqual([{ id: "results", title: "Results", cells: [] }]);
  });
});

describe("renderMessageContent", () => {
  it("escapes HTML entities in plain text", () => {
    const html = renderMessageContent("<script>alert('xss')</script>", [], API_BASE);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("links URLs, <url> without its brackets, and leaves trailing punctuation out of links", () => {
    const link = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    expect(renderMessageContent("Visit https://a.com and https://b.com", [], API_BASE))
      .toBe(`Visit ${link("https://a.com")} and ${link("https://b.com")}`);
    expect(renderMessageContent("see <https://example.com/a>.", [], API_BASE)).toBe(`see ${link("https://example.com/a")}.`);
    expect(renderMessageContent("(https://example.com/b)", [], API_BASE)).toBe(`(${link("https://example.com/b")})`);
    expect(renderMessageContent('a <b> https://x.example/"onmouseover=alert(1)', [], API_BASE)).not.toContain('"onmouseover');
  });

  it("marks @mentions of members, @everyone and @here, but not inside a link", () => {
    const members = new Set(["alice"]);
    expect(renderMessageContent("@alice @bob @everyone @here", [], API_BASE, members))
      .toBe('<span class="mention">@alice</span> @bob <span class="mention">@everyone</span> <span class="mention">@here</span>');
    expect(renderMessageContent("Hey @alice!", [], API_BASE)).toBe("Hey @alice!");
    expect(renderMessageContent("https://x.dev/@alice", [], API_BASE, members)).not.toContain("mention");
  });

  it("replaces :name: custom emoji with img tags", () => {
    const html = renderMessageContent("This is :fire:!", [fire], API_BASE);
    expect(html).toContain('class="custom-emoji"');
    expect(html).toContain(`src="${API_BASE}/files/att-fire/fire.png"`);
  });
});
