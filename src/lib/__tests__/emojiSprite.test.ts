import { describe, expect, it } from "vitest";
import { spriteOf, spriteStyle } from "@/lib/emojiSprite.js";
import { EMOJI_SPRITES, SPRITE_COLUMNS, SPRITE_GLYPH, SPRITE_PITCH } from "@/lib/emojiSprites.js";
import { buildSections, searchSections } from "@/components/emojiPickerData.js";

describe("the emoji picker's sprite sheets", () => {
  it("hold every emoji the picker offers, each in its own category's sheet", () => {
    const sections = buildSections({
      customEmojis: [], standardFavorites: new Set(), customFavoriteIds: new Set(), recents: [], selfId: undefined,
    });
    let offered = 0;
    for (const section of sections) {
      if (section.id === "favorites" || section.id === "recent") continue;
      for (const cell of section.cells) {
        expect(spriteOf(cell.icon!)?.sheet, cell.name).toBe(section.id);
        offered++;
      }
    }
    const inSheets = Object.values(EMOJI_SPRITES).reduce((n, icons) => n + icons.split(" ").length, 0);
    expect(offered).toBe(inSheets);
    // Search finds among the same emoji.
    for (const cell of searchSections("heart", [])[0].cells) expect(spriteOf(cell.icon!), cell.name).not.toBeNull();
  });

  it("place each picture inside its sheet, a clear margin from its neighbours", () => {
    const margin = (SPRITE_PITCH - SPRITE_GLYPH) / 2;
    for (const [sheet, icons] of Object.entries(EMOJI_SPRITES)) {
      const list = icons.split(" ");
      const rows = Math.ceil(list.length / SPRITE_COLUMNS);
      for (const icon of list) {
        const { x, y } = spriteOf(icon)!;
        expect((x - margin) % SPRITE_PITCH, `${sheet} ${icon}`).toBe(0);
        expect((y - margin) % SPRITE_PITCH, `${sheet} ${icon}`).toBe(0);
        expect(x + SPRITE_GLYPH + margin).toBeLessThanOrEqual(SPRITE_COLUMNS * SPRITE_PITCH);
        expect(y + SPRITE_GLYPH + margin).toBeLessThanOrEqual(rows * SPRITE_PITCH);
      }
    }
    expect(spriteOf("no-such-emoji")).toBeNull();
  });

  it("draw a picture at the size asked, the sheet scaled to match", () => {
    const icons = EMOJI_SPRITES.people.split(" ");
    expect(spriteOf(icons[0])).toEqual({ sheet: "people", x: 2, y: 2 });
    const secondRow = spriteOf(icons[SPRITE_COLUMNS + 1])!;
    expect(secondRow).toEqual({ sheet: "people", x: 50, y: 50 });
    expect(spriteStyle(secondRow, 22)).toEqual({
      width: 22,
      height: 22,
      backgroundImage: "url(/emoji-sprites/people.webp)",
      backgroundSize: "240px auto",
      backgroundPosition: "-25px -25px",
    });
  });
});
