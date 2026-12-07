import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createRef } from "react";

vi.mock("@/lib/ws.js", () => ({
  gateway: {
    getStatus: () => "open",
    onStatus: () => () => {},
    send: vi.fn(() => true),
    on: vi.fn(() => () => {}),
    onConnect: vi.fn(() => () => {}),
  },
}));

import type { CustomEmoji } from "@/types/shared.js";
import { buildSections, searchSections } from "../emojiPickerData.js";
import { EmojiSection } from "../EmojiGrid.js";
import { Composer } from "../chat/Composer.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

// What the emoji grid uses that jsdom lacks.
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => vi.unstubAllGlobals());

const PARTY: CustomEmoji = {
  id: "e1", serverId: "s1", name: "party", attachmentId: "a1", filename: "party.png", uploaderId: "u1",
  uploaderUsername: "maya", uploaderImage: null, createdAt: "2026-01-01T00:00:00Z",
};

describe("the emoji grid", () => {
  it("draws standard emoji from their sprite sheet and custom emoji as their uploaded images", () => {
    const people = buildSections({
      customEmojis: [], standardFavorites: new Set(), customFavoriteIds: new Set(), recents: [], selfId: undefined,
    }).find((s) => s.id === "people")!;
    const custom = searchSections("party", [PARTY])[0].cells.filter((c) => c.custom);
    const section = { ...people, cells: [...people.cells.slice(0, 3), ...custom] };
    render(
      <EmojiSection
        section={section}
        pickerId="p"
        activeKey={null}
        scrollRef={createRef()}
        eagerRows={Infinity}
        sectionRef={() => {}}
        onPick={() => {}}
        onHover={() => {}}
        onMenu={() => {}}
      />,
    );
    const cells = [...container.querySelectorAll(".emoji-cell")];
    expect(cells).toHaveLength(4);
    for (const cell of cells.slice(0, 3)) {
      expect(cell.querySelector("img")).toBeNull();
      const sprite = cell.querySelector<HTMLElement>(".emoji-sprite")!;
      expect(sprite.style.backgroundImage).toBe('url("/emoji-sprites/people.webp")');
      expect(sprite.getAttribute("aria-hidden")).toBe("true");
    }
    expect(cells[3].querySelector("img.custom-emoji")).not.toBeNull();
    expect(cells[3].querySelector(".emoji-sprite")).toBeNull();
  });
});

describe("the composer's emoji picker", () => {
  it("opens in the same render as the click, with nothing to load first", () => {
    render(<Composer draftKey="ch1" placeholder="Message general" onSend={() => true} memberNames={new Set()} />);
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Emoji"]')!.click();
    });
    expect(document.querySelector('[role="listbox"][aria-label="Emoji"]')).not.toBeNull();
    expect(document.querySelectorAll('[role="listbox"][aria-label="Emoji"] .emoji-sprite').length).toBeGreaterThan(100);
  });
});
