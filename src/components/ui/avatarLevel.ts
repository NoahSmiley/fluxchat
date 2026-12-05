/**
 * Drives speaking rings from audio levels without React: one requestAnimationFrame loop for every
 * ring on screen, smoothing each level (fast attack, slow release) and writing the ring's opacity
 * straight to its element. The ring's width is fixed (--ring-w), so the face under it never pulses.
 */

interface Ring {
  el: HTMLElement;
  /** The level right now, 0..1, or below 0 to switch the ring off at once. Polled every frame. */
  read: () => number;
  /** Ring width, in px. */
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
  // Silent: hidden. Speaking: 55% to full opacity with the level.
  const opacity = v <= 0 ? 0 : 0.55 + 0.45 * Math.min(1, v * 1.25);
  const key = opacity.toFixed(3);
  if (key === ring.applied) return;
  ring.applied = key;
  ring.el.style.opacity = key;
}

function tick(now: number) {
  const dt = lastTime ? Math.min(now - lastTime, 100) : 16;
  lastTime = now;
  const reduced = !!reducedMotion?.matches;
  for (const ring of rings) {
    const raw = ring.read();
    // Below zero: off this frame, no release (muting; a sentence ending still fades).
    if (raw < 0) {
      ring.value = 0;
      apply(ring);
      continue;
    }
    const target = clamp01(raw);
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
  el.style.setProperty("--ring-w", `${width}px`);
  apply(ring);
  rings.add(ring);
  if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
  return () => {
    rings.delete(ring);
  };
}
