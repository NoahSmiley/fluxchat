/**
 * Drives speaking rings from audio levels without React. Whatever feeds the levels calls
 * `wakeLevels` when they may have changed (a speaking change, a new level sample, mute); on the
 * next frame each ring reads its level once and, if what it should show changed, gets one style
 * write: its new opacity. The ring changes at once, with no fade: on the moment someone speaks,
 * off the moment they stop or mute. The voice engine holds "speaking" across the gaps between
 * words, so an instant ring stays steady. A call where nobody speaks costs no frames, and someone
 * speaking costs one frame per change. The ring's width is fixed (--ring-w), so it never pulses.
 */

interface Ring {
  el: HTMLElement;
  /** The level right now, 0..1 (anything at or below 0 is silent). Read once per wake. */
  read: () => number;
  /** The opacity last written. */
  applied: string;
}

/** Under reduced motion the ring shows at full strength above this level, and not at all below it. */
const REDUCED_THRESHOLD = 0.02;

const rings = new Set<Ring>();
let frame = 0;

const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0);

/** Silent: hidden. Speaking: 55% to full opacity with the level. */
const opacityOf = (v: number) => (v <= 0 ? 0 : 0.55 + 0.45 * Math.min(1, v * 1.25)).toFixed(3);

/** The opacity a ring should show for `raw`. */
function targetOf(raw: number): string {
  const level = clamp01(raw);
  if (reducedMotion?.matches) return opacityOf(level > REDUCED_THRESHOLD ? 1 : 0);
  return opacityOf(level);
}

function apply(ring: Ring) {
  const opacity = targetOf(ring.read());
  if (opacity === ring.applied) return;
  ring.el.style.opacity = opacity;
  ring.applied = opacity;
}

function schedule() {
  if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
}

function tick() {
  frame = 0;
  for (const ring of rings) apply(ring);
}

/** A level a ring reads may have changed: look again on the next frame. */
export function wakeLevels() {
  if (rings.size > 0) schedule();
}

reducedMotion?.addEventListener?.("change", wakeLevels);

/** Starts driving `el` from `read`; returns the function that stops it. */
export function trackLevel(el: HTMLElement, read: () => number, width: number): () => void {
  // Starts off; the next frame brings it to its level (a ring that mounts mid-sentence comes on).
  const ring: Ring = { el, read, applied: opacityOf(0) };
  el.style.setProperty("--ring-w", `${width}px`);
  el.style.opacity = ring.applied;
  rings.add(ring);
  schedule();
  return () => {
    rings.delete(ring);
  };
}
