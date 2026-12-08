import type { CSSProperties } from "react";
import { EMOJI_SPRITES, SPRITE_COLUMNS, SPRITE_GLYPH, SPRITE_PITCH } from "./emojiSprites.js";

/**
 * Where a standard emoji sits in the picker's sprite sheets (public/emoji-sprites, made by
 * scripts/emoji-sprites.py): its category's sheet, and its picture's top-left corner there, in
 * the sheet's pixels. Each picture is SPRITE_GLYPH px square, drawn at twice the size it is
 * shown in the picker, with a clear margin around it so a scaled sheet never shows a
 * neighbour's edge.
 */
export interface SpritePlace {
  sheet: string;
  x: number;
  y: number;
}

let places: Map<string, SpritePlace> | undefined;

function index(): Map<string, SpritePlace> {
  const map = new Map<string, SpritePlace>();
  const margin = (SPRITE_PITCH - SPRITE_GLYPH) / 2;
  for (const [sheet, icons] of Object.entries(EMOJI_SPRITES)) {
    icons.split(" ").forEach((icon, i) => {
      if (map.has(icon)) return;
      map.set(icon, {
        sheet,
        x: (i % SPRITE_COLUMNS) * SPRITE_PITCH + margin,
        y: Math.floor(i / SPRITE_COLUMNS) * SPRITE_PITCH + margin,
      });
    });
  }
  return map;
}

/** The sheet and place of a bundled emoji image (lib/emoji.ts emojiIcon), or null if no sheet has it. */
export function spriteOf(icon: string): SpritePlace | null {
  places ??= index();
  return places.get(icon) ?? null;
}

/** Draws `place` `size` CSS px square: the sheet scaled so its picture is that size. */
export function spriteStyle(place: SpritePlace, size: number): CSSProperties {
  const scale = size / SPRITE_GLYPH;
  return {
    width: size,
    height: size,
    backgroundImage: `url(${import.meta.env.BASE_URL}emoji-sprites/${place.sheet}.webp)`,
    backgroundSize: `${SPRITE_COLUMNS * SPRITE_PITCH * scale}px auto`,
    backgroundPosition: `${-place.x * scale}px ${-place.y * scale}px`,
  };
}
