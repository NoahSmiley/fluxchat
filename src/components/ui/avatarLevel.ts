/**
 * Drives speaking rings from audio levels without React. Whatever feeds the levels calls
 * `wakeLevels` when they may have changed (a speaking change, a new level sample, mute); on the
 * next frame each ring reads its level once and, if what it should show changed, gets one style
 * write: its new opacity, and how to get there. The fade itself is a CSS transition the compositor
 * runs (Avatar.css): quick when a ring comes on, slow when speech ends, none when someone mutes. A
 * call where nobody speaks costs no frames, and someone speaking costs one frame per change, not
 * one per frame of the fade. The ring's width is fixed (--ring-w), so the face under it never pulses.
 */

interface Ring {
  el: HTMLElement;
  /** The level right now, 0..1, or below 0 to switch the ring off at once. Read once per wake. */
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

/** The opacity a ring should show for `raw`, and whether it gets there at once (a mute). */
function targetOf(raw: number): { opacity: string; cut: boolean } {
  if (raw < 0) return { opacity: opacityOf(0), cut: true };
  if (reducedMotion?.matches) return { opacity: clamp01(raw) > REDUCED_THRESHOLD ? opacityOf(1) : opacityOf(0), cut: false };
  return { opacity: opacityOf(clamp01(raw)), cut: false };
}

function apply(ring: Ring) {
  const { opacity, cut } = targetOf(ring.read());
  if (opacity === ring.applied) return;
  // Below zero: off at once, no fade (muting; a sentence ending still fades).
  ring.el.dataset.ring = cut ? "cut" : Number(opacity) > Number(ring.applied || 0) ? "rise" : "fall";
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
  el.dataset.ring = "cut";
  el.style.opacity = ring.applied;
  rings.add(ring);
  schedule();
  return () => {
    rings.delete(ring);
  };
}
