import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { originOf, placeFloating, type Align, type Placement, type Rect, type Side } from "./position.js";

/** A placement, and the point on the box its motion grows from (the anchor's side of it). */
type FloatingPlacement = Placement & { origin: string };

export interface FloatingOptions {
  side?: Side;
  align?: Align;
  offset?: number;
  alignOffset?: number;
  /** Follow the anchor while the page scrolls or the window resizes (popovers, listboxes). */
  track?: boolean;
  /** An area to stay inside besides the window, such as the dialog a list opens in. */
  getBounds?: () => Rect | null;
}

/**
 * Places the element in `ref` beside the anchor (see placeFloating). Until the first measurement
 * the placement is null: render the element hidden so it can be measured without a flash.
 * Re-places when `key` changes (a new anchor position, different content).
 */
export function useFloating(
  ref: RefObject<HTMLElement | null>,
  getAnchor: () => Rect | null,
  { side = "bottom", align = "start", offset = 4, alignOffset = 0, track = false, getBounds }: FloatingOptions,
  key: unknown,
): FloatingPlacement | null {
  const [placement, setPlacement] = useState<FloatingPlacement | null>(null);
  const anchorRef = useRef(getAnchor);
  const boundsRef = useRef(getBounds);
  useLayoutEffect(() => {
    anchorRef.current = getAnchor;
    boundsRef.current = getBounds;
  });

  const update = useCallback(() => {
    const el = ref.current;
    const anchor = anchorRef.current();
    if (!el || !anchor) return;
    const bounds = boundsRef.current?.() ?? null;
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    const placed = placeFloating(anchor, size, { side, align, offset, alignOffset, bounds });
    const next = { ...placed, origin: originOf(anchor, placed, size) };
    setPlacement((prev) => (prev && prev.left === next.left && prev.top === next.top && prev.side === next.side && prev.origin === next.origin ? prev : next));
  }, [ref, side, align, offset, alignOffset]);

  useLayoutEffect(update, [update, key]);

  useEffect(() => {
    if (!track) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [track, update]);

  return placement;
}

/**
 * Inline style for a floating element: invisible until placed. Not visibility: hidden, which
 * would stop it taking focus in the same commit (menus focus themselves on open). Placed, it
 * grows from its anchor.
 */
export function floatingStyle(placement: FloatingPlacement | null): CSSProperties {
  return placement
    ? { left: placement.left, top: placement.top, transformOrigin: placement.origin }
    : { left: 0, top: 0, opacity: 0, pointerEvents: "none" };
}
