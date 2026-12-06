import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Sizes the call grid: the column count that makes tiles largest in the space available, with
 * every tile the same size. Below the minimum width tiles stop shrinking and the grid scrolls:
 * in the smallest window that is past nine people.
 */

export const TILE_GAP = 12;
const TILE_ASPECT = 16 / 10;
const MIN_TILE_WIDTH = 176;
/** Larger tiles would only be more empty space around the same avatar. */
const MAX_TILE_WIDTH = 440;
/** Layouts whose tiles are at least this share of the largest count as just as good. */
const NEAR_LARGEST = 0.78;
/** Before the grid is measured (and in tests): a tile that fits most windows. */
const FALLBACK = { columns: 3, tileWidth: 300, tileHeight: Math.round(300 / TILE_ASPECT) };

export interface TileLayout {
  columns: number;
  tileWidth: number;
  tileHeight: number;
}

export function tileLayout(count: number, width: number, height: number): TileLayout {
  if (count < 1 || !(width > 0) || !(height > 0)) return FALLBACK;
  const candidates = Array.from({ length: count }, (_, i) => {
    const cols = i + 1;
    const rows = Math.ceil(count / cols);
    const byWidth = (width - TILE_GAP * (cols - 1)) / cols;
    const byHeight = ((height - TILE_GAP * (rows - 1)) / rows) * TILE_ASPECT;
    return { cols, rows, fit: Math.min(byWidth, byHeight, MAX_TILE_WIDTH) };
  });
  // Tiles near the largest possible size, in as few rows as possible: three in a row, not two
  // over one; five as three over two.
  const largest = Math.max(...candidates.map((c) => c.fit));
  const best = candidates
    .filter((c) => c.fit >= largest * NEAR_LARGEST)
    .sort((a, b) => a.rows - b.rows || b.fit - a.fit)[0];
  let columns = best.cols;
  let tileWidth = best.fit;
  if (tileWidth < MIN_TILE_WIDTH) {
    columns = Math.max(1, Math.min(count, Math.floor((width + TILE_GAP) / (MIN_TILE_WIDTH + TILE_GAP))));
    tileWidth = Math.max(MIN_TILE_WIDTH, (width - TILE_GAP * (columns - 1)) / columns);
  }
  tileWidth = Math.floor(Math.min(tileWidth, MAX_TILE_WIDTH));
  return { columns, tileWidth, tileHeight: Math.round(tileWidth / TILE_ASPECT) };
}

/** The avatar for a tile this wide: 96px on large tiles, 80 and 72 on medium ones, 56 on the smallest. */
export function avatarSizeFor(tileWidth: number): number {
  if (tileWidth >= 340) return 96;
  if (tileWidth >= 260) return 80;
  if (tileWidth >= 220) return 72;
  return 56;
}

/** The layout for `count` tiles in `ref`'s content box, kept current as it resizes. */
export function useTileLayout(ref: RefObject<HTMLElement | null>, count: number): TileLayout {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const height = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      setSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  return size ? tileLayout(count, size.width, size.height) : FALLBACK;
}
