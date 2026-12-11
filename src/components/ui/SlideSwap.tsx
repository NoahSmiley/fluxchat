import { Component, createRef, type CSSProperties, type ReactNode } from "react";
import { DURATION, EASE_ENTER, EASE_EXIT, exitMs, reducedMotion, TRAVEL } from "@/lib/motion.js";
import type { Side } from "./internal/position.js";

/** Animations this file starts carry this id. */
const SWAP_ID = "slide-swap";

/** The offset, in px, of something `travel` away on `side`. */
function offset(side: Side, travel: number): [number, number] {
  switch (side) {
    case "left": return [-travel, 0];
    case "right": return [travel, 0];
    case "top": return [0, -travel];
    case "bottom": return [0, travel];
  }
}

/**
 * Slides `el` in from `side`, `travel` px away, on the arriving timing, opacity riding along for
 * the first 40%. Transform and opacity only; nothing waits on it. Under reduced motion it lands as
 * it is. `crossing`: a copy of what it replaces is leaving over the same place (SlideSwap), so it
 * shows only from a fifth of the way, as that one has mostly gone: the two never read over each
 * other.
 */
export function slideIn(el: HTMLElement, side: Side, travel: number = TRAVEL.tab, { crossing = false } = {}): void {
  if (typeof el.animate !== "function" || reducedMotion()) return;
  for (const a of el.getAnimations()) if (a.id === SWAP_ID) a.cancel();
  const [x, y] = offset(side, travel);
  // The slide eases on the arriving curve, piece by piece; opacity follows the clock.
  const frames: Keyframe[] = crossing
    ? [
        { transform: `translate(${x}px, ${y}px)`, opacity: 0, easing: EASE_ENTER },
        { opacity: 0, offset: 0.2, easing: "linear" },
        { opacity: 1, offset: 0.5 },
        { transform: "translate(0px, 0px)", opacity: 1 },
      ]
    : [{ transform: `translate(${x}px, ${y}px)`, opacity: 0, easing: EASE_ENTER }, { opacity: 1, offset: 0.4 }, { transform: "translate(0px, 0px)", opacity: 1 }];
  el.animate(frames, { duration: DURATION.enter, easing: "linear" }).id = SWAP_ID;
}

interface SlideSwapProps {
  /** What is showing: a change of key is a switch. */
  swapKey: string;
  /** Which side the new content comes in from, given the old key and the new; null: no motion. */
  from: (previous: string, next: string) => Side | null;
  /** How far, in px: a tab's travel by default (32px). */
  travel?: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/**
 * Content that switches between siblings (tabs, pages, steps), moving as it does: the new one
 * slides in from its side as a copy of the old one slides out the other way, both on the app's
 * timing (docs/MOTION.md). The copy stands where the old one showed, out of reach, its scroll
 * kept, and is gone when its slide ends. Its parent should clip (overflow: hidden) where the two
 * would cross something else.
 */
export class SlideSwap extends Component<SlideSwapProps> {
  private ref = createRef<HTMLDivElement>();
  private ghosts = new Set<HTMLElement>();

  getSnapshotBeforeUpdate(prev: SlideSwapProps) {
    const el = this.ref.current;
    if (prev.swapKey === this.props.swapKey || !el || typeof el.animate !== "function" || reducedMotion()) return null;
    const side = this.props.from(prev.swapKey, this.props.swapKey);
    if (!side) return null;
    // A copy of what shows now, and where its scrolled parts were scrolled to.
    const ghost = el.cloneNode(true) as HTMLElement;
    const scrolled: [number, number, number][] = [];
    [el, ...el.querySelectorAll("*")].forEach((node, i) => {
      if (node.scrollTop || node.scrollLeft) scrolled.push([i, node.scrollTop, node.scrollLeft]);
    });
    return { side, ghost, rect: el.getBoundingClientRect(), scrolled };
  }

  componentDidUpdate(_prev: SlideSwapProps, _state: unknown, snap: { side: Side; ghost: HTMLElement; rect: DOMRect; scrolled: [number, number, number][] } | null) {
    const el = this.ref.current;
    if (!snap || !el?.parentElement) return;
    for (const old of this.ghosts) old.remove();
    this.ghosts.clear();

    const { side, ghost, rect, scrolled } = snap;
    const travel = this.props.travel ?? TRAVEL.tab;
    ghost.inert = true;
    // Glide and its flow mode leave it alone: it's a copy on its way out.
    ghost.dataset.glideGhost = "";
    ghost.setAttribute("aria-hidden", "true");
    // Its insides' entrances must not play again as it goes back in.
    for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) node.style.animation = "none";
    Object.assign(ghost.style, { position: "absolute", margin: "0", width: `${rect.width}px`, height: `${rect.height}px`, pointerEvents: "none" });
    el.parentElement.insertBefore(ghost, el);
    const cb = (ghost.offsetParent as HTMLElement | null) ?? document.body;
    const r = cb.getBoundingClientRect();
    ghost.style.left = `${rect.left - r.left - cb.clientLeft + cb.scrollLeft}px`;
    ghost.style.top = `${rect.top - r.top - cb.clientTop + cb.scrollTop}px`;
    const nodes = [ghost, ...ghost.querySelectorAll("*")];
    for (const [i, top, left] of scrolled) {
      const node = nodes[i];
      if (node) {
        node.scrollTop = top;
        node.scrollLeft = left;
      }
    }
    this.ghosts.add(ghost);

    // The old one leaves the way the new one doesn't come from, gone by halfway: pages are
    // see-through, and the new one comes in over the same place.
    const [x, y] = offset(side, travel);
    const exit = exitMs(DURATION.enter);
    const out = ghost.animate(
      [{ transform: "translate(0px, 0px)" }, { transform: `translate(${-x}px, ${-y}px)` }],
      { duration: exit, easing: EASE_EXIT, fill: "forwards" },
    );
    out.id = SWAP_ID;
    ghost.animate({ opacity: [1, 0] }, { duration: exit / 2, easing: "linear", fill: "forwards" }).id = SWAP_ID;
    out.onfinish = () => {
      ghost.remove();
      this.ghosts.delete(ghost);
    };
    slideIn(el, side, travel, { crossing: true });
  }

  componentWillUnmount() {
    for (const ghost of this.ghosts) ghost.remove();
    this.ghosts.clear();
  }

  render() {
    return <div ref={this.ref} className={this.props.className} style={this.props.style}>{this.props.children}</div>;
  }
}

/** For content listed in `order` (tabs left to right, or top to bottom): the side a switch comes from. */
export function sideInOrder(order: readonly string[], axis: "x" | "y") {
  return (previous: string, next: string): Side | null => {
    const a = order.indexOf(previous);
    const b = order.indexOf(next);
    if (a < 0 || b < 0 || a === b) return null;
    if (axis === "x") return b > a ? "right" : "left";
    return b > a ? "bottom" : "top";
  };
}
