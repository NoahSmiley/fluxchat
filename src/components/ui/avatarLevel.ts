/**
 * Drives speaking rings from audio levels without React: one requestAnimationFrame loop for every
 * ring on screen, smoothing each level (fast attack, slow release) and writing the ring's width
 * and opacity straight to its element.
 */

interface Ring {
  el: HTMLElement;
  /** The level right now, 0..1. Polled every frame. */
  read: () => number;
  /** Ring width at full level, in px. */
  width: number;
  value: number;
  applied: string;
}

const ATTACK_MS = 40;
const RELEASE_MS = 220;
/** Under reduced motion the ring shows at full strength above this level, and not at all below it. */
const REDUCED_THRESHOLD = 0.02;

const rings = new Set<Ring>();
let frame = 0;
let lastTime = 0;

const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0);

function apply(ring: Ring) {
  const v = ring.value;
  // Silent: hidden. Speaking: half to full opacity, and 40% to 100% of the full width, with the level.
  const opacity = v <= 0 ? 0 : 0.5 + 0.5 * Math.min(1, v * 1.25);
  const width = ring.width * (0.4 + 0.6 * v);
  const key = `${opacity.toFixed(3)}|${width.toFixed(2)}`;
  if (key === ring.applied) return;
  ring.applied = key;
  ring.el.style.opacity = opacity.toFixed(3);
  ring.el.style.outlineWidth = `${width.toFixed(2)}px`;
}

function tick(now: number) {
  const dt = lastTime ? Math.min(now - lastTime, 100) : 16;
  lastTime = now;
  const reduced = !!reducedMotion?.matches;
  for (const ring of rings) {
    const target = clamp01(ring.read());
    if (reduced) {
      ring.value = target > REDUCED_THRESHOLD ? 1 : 0;
    } else {
      const tau = target > ring.value ? ATTACK_MS : RELEASE_MS;
      ring.value += (target - ring.value) * (1 - Math.exp(-dt / tau));
      if (target === 0 && ring.value < 0.01) ring.value = 0;
    }
    apply(ring);
  }
  if (rings.size > 0) {
    frame = requestAnimationFrame(tick);
  } else {
    frame = 0;
    lastTime = 0;
  }
}

/** Starts driving `el` from `read`; returns the function that stops it. */
export function trackLevel(el: HTMLElement, read: () => number, width: number): () => void {
  const ring: Ring = { el, read, width, value: 0, applied: "" };
  apply(ring);
  rings.add(ring);
  if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
  return () => {
    rings.delete(ring);
  };
}
