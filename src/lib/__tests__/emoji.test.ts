import { describe, it, expect } from "vitest";
import { getEmojiLabel, renderEmoji, renderMessageContent, isEmojiOnly } from "@/lib/emoji.js";
import type { CustomEmoji } from "@/types/shared.js";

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
