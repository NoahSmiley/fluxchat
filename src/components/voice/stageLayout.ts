import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Sizes the voice tab's stage: faces on the page ground, their size following the headcount
 * (112px alone, 96 for up to four, 80 for six, 72 for nine, 64 for a dozen) and stepping down to
 * 48 when their rows don't fit the space, so 1 to 12 people fit the smallest window (940 x 560)
 * without scrolling. Past what fits at 48 the stage scrolls. Under a stream they are a strip of
 * 40px faces, whose columns narrow to fit a dozen in the default window before it slides sideways.
 */

/** Between faces, across and down. */
export const STAGE_GAP = 24;
/** Each face's column: its size, but never narrower than this, so names have room. */
export const STAGE_COLUMN = 88;
/** Under a face: the gap (8) and its name's line (18). */
const NAME_SPACE = 26;
/** Every size a face can take, largest first. */
const SIZES = [112, 96, 80, 72, 64, 56, 48];
/** Up to this many share one row, unless the room is small enough for one row. */
const MAX_PER_ROW = 6;

/** With a stream on the stage: a strip of small faces under it. */
export const STRIP_FACE = 40;
export const STRIP_GAP = 12;
const STRIP_COLUMN = 72;
/** The narrowest a strip's column gets before the strip slides sideways instead. */
const STRIP_MIN_COLUMN = 56;

export interface StageFit {
  /** The faces' diameter, px. */
  size: number;
  /** How many to a row: rows as even as they can be (six as one row, seven as four over three). */
  perRow: number;
}

/** The face size the headcount asks for, before the space has a say. */
export function stageSize(count: number): number {
  if (count <= 1) return 112;
  if (count <= 4) return 96;
  if (count <= 6) return 80;
  if (count <= 9) return 72;
  return 64;
}

/** The largest face, no larger than the headcount asks, whose rows fit `width` x `height`. */
export function stageFit(count: number, width: number, height: number): StageFit {
  const n = Math.max(1, count);
  for (const size of SIZES.filter((s) => s <= stageSize(n))) {
    const column = Math.max(size, STAGE_COLUMN);
    const fits = Math.max(1, Math.floor((width + STAGE_GAP) / (column + STAGE_GAP)));
    const rows = Math.ceil(n / Math.min(fits, n <= 4 ? n : MAX_PER_ROW));
    const perRow = Math.ceil(n / rows);
    if (rows * (size + NAME_SPACE) + (rows - 1) * STAGE_GAP <= height) return { size, perRow };
  }
  // Even the smallest faces don't fit: as many to a row as the width takes, and the stage scrolls.
  const size = SIZES[SIZES.length - 1];
  return { size, perRow: Math.min(n, Math.max(1, Math.floor((width + STAGE_GAP) / (STAGE_COLUMN + STAGE_GAP)))) };
}

/** A strip's column for `count` faces in `width`: 72px, narrowing to 56 to keep them all in sight. */
export function stripColumn(count: number, width: number): number {
  const n = Math.max(1, count);
  const fit = Math.floor((width - (n - 1) * STRIP_GAP) / n);
  return Math.min(STRIP_COLUMN, Math.max(STRIP_MIN_COLUMN, fit));
}

/** `ref`'s content box, kept current as it resizes; null until measured (and in jsdom, which lays nothing out). */
function useContentBox(ref: RefObject<HTMLElement | null>): { width: number; height: number } | null {
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const height = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const next = width > 0 && height > 0 ? { width, height } : null;
      setBox((prev) => (prev && next && prev.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  return box;
}

/** The fit for `count` faces on the stage in `ref`; unmeasured, the headcount's size. */
export function useStageFit(ref: RefObject<HTMLElement | null>, count: number): StageFit {
  const box = useContentBox(ref);
  return box ? stageFit(count, box.width, box.height) : stageFit(count, Infinity, Infinity);
}

/** The column for `count` faces in the strip in `ref`; unmeasured, the full 72px. */
export function useStripColumn(ref: RefObject<HTMLElement | null>, count: number): number {
  const box = useContentBox(ref);
  return box ? stripColumn(count, box.width) : STRIP_COLUMN;
}
