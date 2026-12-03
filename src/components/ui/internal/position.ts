export type Side = "top" | "right" | "bottom" | "left";
export type Align = "start" | "center" | "end";

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Placement {
  left: number;
  top: number;
  /** The side actually used, after flipping; drives the direction of the enter motion. */
  side: Side;
}

const VIEWPORT_MARGIN = 8;
const OPPOSITE: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" };

/** A zero-size rect at a point, for menus opened at the cursor. */
export const pointRect = (x: number, y: number): Rect => ({ left: x, top: y, right: x, bottom: y });

function viewport() {
  return { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight };
}

/** Room between the anchor and the viewport edge on `side`. */
function room(anchor: Rect, side: Side, vw: number, vh: number): number {
  switch (side) {
    case "top": return anchor.top - VIEWPORT_MARGIN;
    case "bottom": return vh - anchor.bottom - VIEWPORT_MARGIN;
    case "left": return anchor.left - VIEWPORT_MARGIN;
    case "right": return vw - anchor.right - VIEWPORT_MARGIN;
  }
}

/** Start coordinate on the cross axis for an alignment. */
function alignStart(start: number, end: number, extent: number, align: Align): number {
  if (align === "start") return start;
  if (align === "end") return end - extent;
  return (start + end) / 2 - extent / 2;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Where to put a floating box of `size` next to `anchor`: on `side` unless it only fits on the
 * opposite one, aligned on the other axis (switching start/end before sliding), always inside
 * the viewport.
 */
export function placeFloating(
  anchor: Rect,
  size: { width: number; height: number },
  { side = "bottom", align = "start", offset = 4, alignOffset = 0 }: { side?: Side; align?: Align; offset?: number; alignOffset?: number } = {},
): Placement {
  const { width: vw, height: vh } = viewport();
  const vertical = side === "top" || side === "bottom";
  const extent = vertical ? size.height : size.width;
  const needed = extent + offset;
  let used = side;
  if (room(anchor, side, vw, vh) < needed && room(anchor, OPPOSITE[side], vw, vh) > room(anchor, side, vw, vh)) {
    used = OPPOSITE[side];
  }

  const main =
    used === "bottom" ? anchor.bottom + offset
    : used === "top" ? anchor.top - offset - size.height
    : used === "right" ? anchor.right + offset
    : anchor.left - offset - size.width;

  const [crossStart, crossEnd, crossExtent, crossViewport] = vertical
    ? [anchor.left, anchor.right, size.width, vw]
    : [anchor.top, anchor.bottom, size.height, vh];
  let cross = alignStart(crossStart, crossEnd, crossExtent, align) + alignOffset;
  const overflowsEnd = cross + crossExtent > crossViewport - VIEWPORT_MARGIN;
  const overflowsStart = cross < VIEWPORT_MARGIN;
  if (align === "start" && overflowsEnd) cross = alignStart(crossStart, crossEnd, crossExtent, "end") - alignOffset;
  else if (align === "end" && overflowsStart) cross = alignStart(crossStart, crossEnd, crossExtent, "start") - alignOffset;
  cross = clamp(cross, VIEWPORT_MARGIN, crossViewport - VIEWPORT_MARGIN - crossExtent);

  const mainClamped = vertical
    ? clamp(main, VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - size.height)
    : clamp(main, VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - size.width);

  return vertical
    ? { left: Math.round(cross), top: Math.round(mainClamped), side: used }
    : { left: Math.round(mainClamped), top: Math.round(cross), side: used };
}

export function rectOf(el: Element): Rect {
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left, top, right, bottom };
}
