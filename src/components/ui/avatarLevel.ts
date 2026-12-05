/**
 * Drives speaking rings from audio levels without React: one requestAnimationFrame loop for every
 * ring on screen, smoothing each level (fast attack, slow release) and writing the ring's opacity
 * straight to its element. The ring's width is fixed (--ring-w), so the face under it never pulses.
 *
 * The loop runs only while a ring is still moving. Once every ring shows what its level asks for,
 * it stops, and whatever feeds the levels calls `wakeLevels` when they may have changed (a
 * speaking change, a new level sample, mute): a call where nobody speaks costs no frames.
 */

interface Ring {
  el: HTMLElement;
  /** The level right now, 0..1, or below 0 to switch the ring off at once. Read every frame while awake. */
  read: () => number;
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
/** The display's frame interval, as last seen: the first frame after a wake moves by that much. */
let frameMs = 16;

const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0);

/** Silent: hidden. Speaking: 55% to full opacity with the level. */
const opacityOf = (v: number) => (v <= 0 ? 0 : 0.55 + 0.45 * Math.min(1, v * 1.25)).toFixed(3);

function apply(ring: Ring) {
  const key = opacityOf(ring.value);
  if (key === ring.applied) return;
  ring.applied = key;
  ring.el.style.opacity = key;
}

function schedule() {
  if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
}

function tick(now: number) {
  frame = 0;
  const dt = lastTime ? Math.min(now - lastTime, 100) : frameMs;
  if (lastTime) frameMs = dt;
  lastTime = now;
  const reduced = !!reducedMotion?.matches;
  let moving = false;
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
      // Close enough that the opacity shown is the target's: from here on it would not change.
      if (ring.value !== target && opacityOf(ring.value) === opacityOf(target)) ring.value = target;
      if (ring.value !== target) moving = true;
    }
    apply(ring);
  }
  if (moving) schedule();
  else lastTime = 0;
}

/** A level a ring reads may have changed: look again on the next frame. */
export function wakeLevels() {
  if (rings.size > 0) schedule();
}

reducedMotion?.addEventListener?.("change", wakeLevels);

/** Starts driving `el` from `read`; returns the function that stops it. */
export function trackLevel(el: HTMLElement, read: () => number, width: number): () => void {
  const ring: Ring = { el, read, value: 0, applied: "" };
  el.style.setProperty("--ring-w", `${width}px`);
  apply(ring);
  rings.add(ring);
  schedule();
  return () => {
    rings.delete(ring);
  };
}
