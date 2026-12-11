import { DURATION, EASE_EXIT, exitMs, reducedMotion, TRAVEL } from "./motion.js";

/**
 * Exits for what React takes away at once: a copy of the element is left where it was, plays its
 * way out, and goes (docs/MOTION.md: what disappears moves). The copy is out of reach, keeps what
 * its scrolled parts were scrolled to, and is never left behind (it goes when its animation ends or
 * is cancelled).
 */

/**
 * Leaves a copy of `el` playing `keyframes` once React has taken it away. Call it from a layout
 * effect's cleanup, where `el` is still in place. `lift`: the copy stands out of the flow, over
 * where `el` was (so what takes its place moves in at once); otherwise it keeps its place in the
 * flow until it's gone. Nothing happens if `el`'s parent goes too (a whole view swapped out) or
 * under reduced motion.
 */
export function leaveCopy(el: HTMLElement, keyframes: Keyframe[], timing: KeyframeAnimationOptions, { lift = false } = {}) {
  if (typeof el.animate !== "function" || reducedMotion()) return;
  const parent = el.parentElement;
  const next = el.nextSibling;
  if (!parent) return;
  const box = el.getBoundingClientRect();
  const scrolled: [number, number, number][] = [];
  [el, ...el.querySelectorAll("*")].forEach((node, i) => {
    if (node.scrollTop || node.scrollLeft) scrolled.push([i, node.scrollTop, node.scrollLeft]);
  });
  queueMicrotask(() => {
    if (el.isConnected || !parent.isConnected) return;
    const copy = el.cloneNode(true) as HTMLElement;
    copy.inert = true;
    // Glide and its flow mode leave it alone: it's a copy on its way out.
    copy.dataset.glideGhost = "";
    copy.setAttribute("aria-hidden", "true");
    // Its own and its insides' entrances must not play again as it goes back in.
    for (const node of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) node.style.animation = "none";
    copy.style.pointerEvents = "none";
    parent.insertBefore(copy, next && next.parentNode === parent ? next : null);
    if (lift) {
      const cb = (copy.offsetParent as HTMLElement | null) ?? parent;
      const r = cb.getBoundingClientRect();
      Object.assign(copy.style, {
        position: "absolute",
        margin: "0",
        left: `${box.left - r.left - cb.clientLeft + cb.scrollLeft}px`,
        top: `${box.top - r.top - cb.clientTop + cb.scrollTop}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
        right: "auto",
        bottom: "auto",
      });
    }
    const nodes = [copy, ...copy.querySelectorAll("*")];
    for (const [i, top, left] of scrolled) {
      const node = nodes[i];
      if (node) {
        node.scrollTop = top;
        node.scrollLeft = left;
      }
    }
    const out = copy.animate(keyframes, timing);
    out.onfinish = () => copy.remove();
    out.oncancel = () => copy.remove();
  });
}

/**
 * Messages that were just deleted, so their rows can tell being deleted from merely leaving the
 * screen (scrolled out of the window, another channel opened): only a deleted one slides out.
 * The store marks one as its deletion arrives; the mark lasts a moment.
 */
const gone = new Set<string>();

export function markGone(id: string) {
  gone.add(id);
  setTimeout(() => gone.delete(id), 1000);
}

/**
 * A deleted message's row: it slides out to the left where it was (a tab's travel: a row is wide),
 * opacity going over the rest of the way after the first 30%, on the leaving timing, keeping its
 * place; then the list closes the gap. Call it from a layout effect's cleanup.
 */
export function slideOutInPlace(el: HTMLElement, id: string) {
  if (!gone.has(id)) return;
  leaveCopy(
    el,
    [{ transform: "translateX(0px)", opacity: 1 }, { opacity: 1, offset: 0.3 }, { transform: `translateX(${-TRAVEL.tab}px)`, opacity: 0 }],
    { duration: exitMs(DURATION.enter), easing: EASE_EXIT, fill: "forwards" },
  );
}
