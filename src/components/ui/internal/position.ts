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

/**
 * Where floating layers may go: the window below the app's titlebar, so a menu or picker never
 * covers the window buttons (modals leave it uncovered too, LayerPortal.css).
 */
function viewport(): Rect {
  const titlebar = document.querySelector(".titlebar");
  return {
    left: 0,
    top: titlebar ? Math.max(0, titlebar.getBoundingClientRect().bottom) : 0,
    right: document.documentElement.clientWidth || window.innerWidth,
    bottom: window.innerHeight,
  };
}

/** `bounds` cut to the viewport, when given (a dialog a list must stay inside). */
function area(bounds?: Rect | null): Rect {
  const view = viewport();
  if (!bounds) return view;
  return {
    left: Math.max(view.left, bounds.left),
    top: Math.max(view.top, bounds.top),
    right: Math.min(view.right, bounds.right),
    bottom: Math.min(view.bottom, bounds.bottom),
  };
}

/** The widest a floating box may be inside `bounds` (or the viewport), its margins kept. */
export function maxFloatingWidth(bounds?: Rect | null): number {
  const { left, right } = area(bounds);
  return Math.max(0, right - left - 2 * VIEWPORT_MARGIN);
}

/** Room between the anchor and the area's edge on `side`. */
function room(anchor: Rect, side: Side, a: Rect): number {
  switch (side) {
    case "top": return anchor.top - a.top - VIEWPORT_MARGIN;
    case "bottom": return a.bottom - anchor.bottom - VIEWPORT_MARGIN;
    case "left": return anchor.left - a.left - VIEWPORT_MARGIN;
    case "right": return a.right - anchor.right - VIEWPORT_MARGIN;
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
 * the viewport below the titlebar, and inside `bounds` too when given.
 */
export function placeFloating(
  anchor: Rect,
  size: { width: number; height: number },
  { side = "bottom", align = "start", offset = 4, alignOffset = 0, bounds }: { side?: Side; align?: Align; offset?: number; alignOffset?: number; bounds?: Rect | null } = {},
): Placement {
  const a = area(bounds);
  const vertical = side === "top" || side === "bottom";
  const extent = vertical ? size.height : size.width;
  const needed = extent + offset;
  let used = side;
  if (room(anchor, side, a) < needed && room(anchor, OPPOSITE[side], a) > room(anchor, side, a)) {
    used = OPPOSITE[side];
  }

  const main =
    used === "bottom" ? anchor.bottom + offset
    : used === "top" ? anchor.top - offset - size.height
    : used === "right" ? anchor.right + offset
    : anchor.left - offset - size.width;

  const [crossStart, crossEnd, crossExtent, crossMin, crossMax] = vertical
    ? [anchor.left, anchor.right, size.width, a.left, a.right]
    : [anchor.top, anchor.bottom, size.height, a.top, a.bottom];
  let cross = alignStart(crossStart, crossEnd, crossExtent, align) + alignOffset;
  const overflowsEnd = cross + crossExtent > crossMax - VIEWPORT_MARGIN;
  const overflowsStart = cross < crossMin + VIEWPORT_MARGIN;
  if (align === "start" && overflowsEnd) cross = alignStart(crossStart, crossEnd, crossExtent, "end") - alignOffset;
  else if (align === "end" && overflowsStart) cross = alignStart(crossStart, crossEnd, crossExtent, "start") - alignOffset;
  cross = clamp(cross, crossMin + VIEWPORT_MARGIN, crossMax - VIEWPORT_MARGIN - crossExtent);

  const mainClamped = vertical
    ? clamp(main, a.top + VIEWPORT_MARGIN, a.bottom - VIEWPORT_MARGIN - size.height)
    : clamp(main, a.left + VIEWPORT_MARGIN, a.right - VIEWPORT_MARGIN - size.width);

  return vertical
    ? { left: Math.round(cross), top: Math.round(mainClamped), side: used }
    : { left: Math.round(mainClamped), top: Math.round(cross), side: used };
}

/**
 * Where on a floating box placed beside `anchor` its motion grows from: the anchor's middle, on
 * the box's edge that faces it. Menus, popovers and tooltips scale from 0.97 about this point.
 */
export function originOf(anchor: Rect, placement: Placement, size: { width: number; height: number }): string {
  const clampTo = (v: number, max: number) => Math.round(Math.min(Math.max(v, 0), max));
  const x = clampTo((anchor.left + anchor.right) / 2 - placement.left, size.width);
  const y = clampTo((anchor.top + anchor.bottom) / 2 - placement.top, size.height);
  switch (placement.side) {
    case "bottom": return `${x}px 0px`;
    case "top": return `${x}px ${Math.round(size.height)}px`;
    case "right": return `0px ${y}px`;
    case "left": return `${Math.round(size.width)}px ${y}px`;
  }
}

export function rectOf(el: Element): Rect {
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left, top, right, bottom };
}
