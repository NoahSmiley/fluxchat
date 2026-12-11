import { FADE_ID, MOVE_ID } from "./glide.js";
import { DURATION, EASE_ENTER, EASE_EXIT, exitMs, POP_IN, POP_TIMING, REDUCED_MS, reducedMotion, SCALE, TRAVEL } from "./motion.js";

/**
 * Glide's flow mode: what sits side by side, in rows and grids, moved by the compositor the way
 * Glide moves the sidebar (src/lib/glide.ts).
 *
 * Glide moves the sidebar's stack, where a room rides in behind the voice panel and a card's
 * surface stretches. Elsewhere things sit side by side, wrap, and move both ways: tiles in the
 * call grid (which change size as people come and go), people on the rail (down an edge or along
 * a bar), reaction chips under a message, stream thumbnails in their row, toasts in their corner.
 * Flow mode moves them after the fact (FLIP), like Glide: the DOM changes at once to where things
 * end up, and before the browser paints, every element marked `data-glide` that moved is put back
 * where it showed with a transform and animated home, on transform and opacity only.
 * - Moved: slides from where it showed (also from mid-flight) to where it is, across and down.
 *   `data-glide="scale"` also scales from the size it had, so a tile that shrinks or grows as
 *   people come and go keeps its shape and lands at its size.
 * - New, and leaving, by the `motion` it's installed with (docs/MOTION.md):
 *   - "drop": drops into place from 12px above, and slides back up that way as it goes (rows in a
 *     list: people on the rail, conversations, channels, pins).
 *   - "pop": pops in where it lands, 0.6 to 1.05 to 1, and shrinks away (reaction chips).
 *   - "edge": slides in from the right edge it lives on, all of its width, and back out there
 *     (toasts in their corner).
 *   - "fade" (the default, kept for the stream thumbnails until the call view moves them on its
 *     own): fades in rising 8px, and fades out where it was. It runs on its own older timing.
 *   Every motion but "fade" runs on the app's timing: 200ms on its arriving curve, leaving in 140ms.
 * - Leaving (removed from the DOM, or `data-state="exiting"` from AnimatedList): lifted out of the
 *   flow where it showed, so the rest close over its place, and played out there; under them when
 *   its container isolates (`isolation: isolate`). What's removed leaves a copy, and a video in it
 *   keeps playing while it goes.
 * - `data-glide="slide"`: only moves; it comes and goes as it is (a part whose own styles say
 *   whether it shows, like a message's add-reaction chip).
 * - Positions count within each element's container, so a container that moves as a whole (a
 *   message whose embed arrived above its reactions) takes its items with it at once, as before.
 *   `frame: "root"` counts them within the root instead (the call grid, whose list of tiles
 *   re-centers as it changes); `anchor: "end"` from the bottom right (a stack that grows up from
 *   a corner, like the toasts; it doesn't scroll).
 * - What's there when it's installed stays as it is; only changes from then on move. With
 *   `settle`, so does what arrives in its first moments (a message's reactions, fetched after it).
 * - Under prefers-reduced-motion nothing moves: what arrives crossfades in a frame (90ms or less
 *   for "fade"), and what leaves goes at once.
 */

const TRACKED = "[data-glide]";
const GHOST = "[data-glide-ghost]";

interface Box { left: number; top: number; width: number; height: number }

/** Where layout puts an element: within its frame (`in`) and within the root. */
interface Spot { in: Element; frame: Box; root: Box }

/** How new elements arrive and leaving ones go (see above). */
type FlowMotion = "fade" | "drop" | "pop" | "edge";

export interface GlideFlowOptions {
  /** What positions count within: each element's container (the default), or the root. */
  frame?: "parent" | "root";
  /** Where they count from: the frame's top left (the default), or its bottom right. */
  anchor?: "start" | "end";
  /** For this long after it's installed (ms), changes land as they are: they arrive with it. */
  settle?: number;
  /** How new elements arrive and leaving ones go: "fade" (the default), "drop", "pop" or "edge". */
  motion?: FlowMotion;
  /**
   * While this says so, changes land as they are and only where things show is noted (a list being
   * dragged to reorder, whose rows the drag moves itself): the next change after moves from there.
   */
  paused?: () => boolean;
}

/** "fade": its own older timing (300ms moves; fades of 220ms after 60ms in, 140ms out; 8px rise). */
export const FLOW_FADE = {
  move: { duration: 300, easing: "cubic-bezier(0.4, 0, 0.2, 1)" },
  fadeIn: { duration: 220, delay: 60, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "backwards" } as KeyframeAnimationOptions,
  fadeOut: { duration: 140, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" } as KeyframeAnimationOptions,
  rise: 8,
} as const;

/** Every other motion: the app's (src/lib/motion.ts). */
const MOVE = { duration: DURATION.enter, easing: EASE_ENTER };
const ARRIVE: KeyframeAnimationOptions = { duration: DURATION.enter, easing: EASE_ENTER, fill: "backwards" };

const LEAVE: KeyframeAnimationOptions = { duration: exitMs(DURATION.enter), easing: EASE_EXIT, fill: "forwards" };
const POP_OUT: KeyframeAnimationOptions = { duration: exitMs(DURATION.small), easing: EASE_EXIT, fill: "forwards" };
/** Toasts travel their own width and the corner's margin (16px), so they start and end off the edge. */
const EDGE = "calc(100% + 16px) 0px";

/**
 * What an arrival plays, on the `translate` and `scale` properties (so it adds to any move on
 * `transform`), with opacity riding along for its first 40%. Not for "fade".
 */
function arrival(motion: Exclude<FlowMotion, "fade">): [Keyframe[], KeyframeAnimationOptions] {
  switch (motion) {
    case "drop": return [[{ translate: `0px ${-TRAVEL.list}px`, opacity: 0 }, { opacity: 1, offset: 0.4 }, { translate: "0px 0px", opacity: 1 }], ARRIVE];
    case "edge": return [[{ translate: EDGE }, { translate: "0px 0px" }], ARRIVE];
    case "pop": return [POP_IN, POP_TIMING];
  }
}

/** What a leaver plays where it's held: back the way it came. */
function departure(motion: Exclude<FlowMotion, "fade">, opacity: string): [Keyframe[], KeyframeAnimationOptions] {
  switch (motion) {
    case "drop": return [[{ translate: "0px 0px" }, { translate: `0px ${-TRAVEL.list}px` }], LEAVE];
    case "edge": return [[{ translate: "0px 0px" }, { translate: EDGE }], LEAVE];
    case "pop": return [[{ scale: "1", opacity }, { scale: String(SCALE.pop), opacity: "0" }], POP_OUT];
  }
}

function stateOf(el: HTMLElement): string | undefined {
  return el.closest<HTMLElement>("[data-state]")?.dataset.state;
}

function cancel(el: Element, id: string) {
  for (const a of el.getAnimations()) if (a.id === id) a.cancel();
}

/** The transform a running glide gives `el` now; null when it isn't gliding. */
function glideOf(el: Element): DOMMatrixReadOnly | null {
  if (!el.getAnimations().some((a) => a.id === MOVE_ID)) return null;
  const t = getComputedStyle(el).transform;
  return !t || t === "none" ? null : new DOMMatrixReadOnly(t);
}

/** Where `layout` shows under the transform `m`, which scales about its middle (the default origin). */
function showing(layout: Box, m: DOMMatrixReadOnly | null): Box {
  if (!m) return layout;
  const width = layout.width * m.a;
  const height = layout.height * m.d;
  return { left: layout.left + (layout.width - width) / 2 + m.e, top: layout.top + (layout.height - height) / 2 + m.f, width, height };
}

/** The layout under `rect`, where an element under the transform `m` shows. */
function under(rect: DOMRect, m: DOMMatrixReadOnly | null): Box {
  if (!m) return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  const width = rect.width / (m.a || 1);
  const height = rect.height / (m.d || 1);
  return { left: rect.left - (width - rect.width) / 2 - m.e, top: rect.top - (height - rect.height) / 2 - m.f, width, height };
}

const differs = (a: Box, b: Box) =>
  Math.abs(a.left - b.left) >= 0.5 || Math.abs(a.top - b.top) >= 0.5 || Math.abs(a.width - b.width) >= 0.5 || Math.abs(a.height - b.height) >= 0.5;

/**
 * The keyframes that take an element from where it showed to where it is; null if it hasn't moved.
 * Without scaling it goes by its corner on the anchor's side: an element that only grew or shrank
 * (a chip's count gaining a digit, a toast's text changing) stays where it is.
 */
function travel(from: Box, to: Box, scale: boolean, anchor: "start" | "end"): string[] | null {
  if (scale && to.width > 0 && to.height > 0) {
    if (!differs(from, to)) return null;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    return [`translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`, "translate(0px, 0px) scale(1, 1)"];
  }
  const end = anchor === "end";
  const dx = from.left - to.left + (end ? from.width - to.width : 0);
  const dy = from.top - to.top + (end ? from.height - to.height : 0);
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return null;
  return [`translate(${dx}px, ${dy}px)`, "translate(0px, 0px)"];
}

/** Out of the flow at its size, and out of reach: nothing can be clicked, focused or read there as it goes. */
function lift(el: HTMLElement, size: Box) {
  el.style.position = "absolute";
  el.style.width = `${size.width}px`;
  el.style.height = `${size.height}px`;
  el.style.margin = "0";
  el.style.pointerEvents = "none";
  el.inert = true;
}

function fadeIn(el: HTMLElement, timing: KeyframeAnimationOptions) {
  el.animate({ opacity: [0, 1] }, timing).id = FADE_ID;
}

function unlift(el: HTMLElement) {
  for (const p of ["position", "width", "height", "margin", "pointerEvents", "zIndex", "top", "left", "visibility"] as const) el.style[p] = "";
  el.inert = false;
}

/** Installs flow mode on `root`; returns its removal. A no-op where the page can't animate (tests). */
export function glideFlow(root: HTMLElement, { frame = "parent", anchor = "start", settle = 0, motion = "fade", paused }: GlideFlowOptions = {}): () => void {
  if (typeof root.animate !== "function" || typeof MutationObserver === "undefined") return () => {};
  const settled = performance.now() + settle;
  // Glide, around it (the sidebar), leaves what this moves to it.
  root.dataset.glideFlow = "";

  /** Each tracked element's layout at the last look. */
  let spots = new WeakMap<HTMLElement, Spot>();
  /** Leaving elements AnimatedList keeps, lifted out of the flow and fading. */
  const ghosts = new Set<HTMLElement>();
  /** The tracks each video showed: its copy plays them (React lets go of the element's own first). */
  const tracks = new WeakMap<HTMLVideoElement, MediaStreamTrack[]>();
  /** Watched for size (observing one again would report it again, and look again, every frame). */
  const sized = new WeakSet<Element>();
  let looked = false;

  const frameOf = (el: HTMLElement): Element => (frame === "root" ? root : el.parentElement ?? root);
  const tracked = () => [...root.querySelectorAll<HTMLElement>(TRACKED)].filter((el) => !ghosts.has(el) && !el.closest(GHOST));

  /** `box` (on screen) within `base` (whose box is `r`), counted from the anchor, as if unscrolled. */
  const within = (box: Box, base: Element, r: DOMRect): Box => (anchor === "end"
    ? { left: box.left - r.right, top: box.top - r.bottom, width: box.width, height: box.height }
    : { left: box.left - r.left + base.scrollLeft, top: box.top - r.top + base.scrollTop, width: box.width, height: box.height });
  /** Where `box` (within `base`, whose box is `r`) is on screen. */
  const onScreen = (box: Box, base: Element, r: DOMRect) => (anchor === "end"
    ? { left: r.right + box.left, top: r.bottom + box.top }
    : { left: r.left + box.left - base.scrollLeft, top: r.top + box.top - base.scrollTop });

  /** A reader of boxes that reads each one once (containers are shared). */
  function boxes() {
    const rects = new Map<Element, DOMRect>();
    return (el: Element) => {
      let r = rects.get(el);
      if (!r) rects.set(el, (r = el.getBoundingClientRect()));
      return r;
    };
  }

  /** Where layout puts `el`, which shows under the transform `m`. */
  function spotOf(el: HTMLElement, rectOf: (el: Element) => DOMRect, m: DOMMatrixReadOnly | null): Spot {
    const box = under(el.getBoundingClientRect(), m);
    const into = frameOf(el);
    return { in: into, frame: within(box, into, rectOf(into)), root: within(box, root, rectOf(root)) };
  }

  function keepTracks(video: HTMLVideoElement) {
    if (typeof MediaStream !== "undefined" && video.srcObject instanceof MediaStream) tracks.set(video, video.srcObject.getTracks());
  }

  function remember(now: Map<HTMLElement, Spot>) {
    spots = new WeakMap();
    for (const [el, spot] of now) {
      spots.set(el, spot);
      if (resize && !sized.has(el)) {
        sized.add(el);
        resize.observe(el);
      }
      for (const video of el.querySelectorAll("video")) keepTracks(video);
    }
  }

  /** Remembers where everything tracked is, at rest. */
  function look() {
    looked = true;
    const rectOf = boxes();
    remember(new Map(tracked().map((el) => [el, spotOf(el, rectOf, glideOf(el))])));
  }

  /** A change that can move something: not only copies coming and going, nor a state that only
   * says an element has arrived (AnimatedList's "entering" turning "idle"). */
  function real(rec: MutationRecord): boolean {
    if (rec.type === "attributes") {
      return rec.attributeName !== "data-state" || rec.oldValue === "exiting" || (rec.target as HTMLElement).dataset.state === "exiting";
    }
    return rec.type !== "childList" || [...rec.addedNodes, ...rec.removedNodes].some((n) => !(n instanceof Element && n.matches(GHOST)));
  }

  /** A copy of a removed element, standing in for it while it fades; its videos keep playing (unless it goes at once). */
  function copyOf(el: HTMLElement, still: boolean): HTMLElement {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.dataset.glideGhost = "";
    delete copy.dataset.glide;
    for (const t of copy.querySelectorAll<HTMLElement>(TRACKED)) delete t.dataset.glide;
    if (still) return copy;
    const videos = copy.querySelectorAll("video");
    el.querySelectorAll("video").forEach((video, i) => {
      const live = tracks.get(video)?.filter((t) => t.readyState === "live");
      const to = videos[i];
      if (!live?.length || !to) return;
      to.srcObject = new MediaStream(live);
      to.muted = true;
      to.play().catch(() => {});
    });
    return copy;
  }

  /** A leaver's way out, where it is held. */
  function goOut(el: HTMLElement, still: boolean, onDone?: () => void) {
    if (still) {
      el.style.visibility = "hidden";
      onDone?.();
      return;
    }
    const opacity = getComputedStyle(el).opacity || "1";
    const a = motion === "fade"
      ? el.animate({ opacity: [opacity, "0"] }, FLOW_FADE.fadeOut)
      : el.animate(...departure(motion, opacity));
    a.id = FADE_ID;
    if (onDone) a.onfinish = onDone;
    // A row is see-through, and the rows below slide up over its place: as it slides up it is
    // gone by halfway, so its words are never under theirs.
    if (motion === "drop") el.animate({ opacity: [opacity, "0"] }, { duration: LEAVE.duration as number / 2, easing: "linear", fill: "forwards" }).id = FADE_ID;
  }

  function pass(records: MutationRecord[]) {
    if (!looked || (settle && performance.now() < settled) || paused?.()) {
      look();
      return;
    }
    if (!records.some(real)) return;
    const els = tracked();
    // Removed outright: each outermost tracked element of a removed node that is gone (React moves
    // a node by taking it out and putting it back: that one is still here, and only moved).
    const removed: { el: HTMLElement; parent: Node; next: Node | null; spot: Spot }[] = [];
    for (const rec of records) {
      if (rec.type !== "childList" || !rec.target.isConnected) continue;
      for (const node of rec.removedNodes) {
        if (!(node instanceof HTMLElement) || node.matches(GHOST)) continue;
        for (const el of node.matches(TRACKED) ? [node] : node.querySelectorAll<HTMLElement>(TRACKED)) {
          const spot = spots.get(el);
          if (!spot || el.isConnected || removed.some((r) => r.el === el)) continue;
          sized.delete(el);
          resize?.unobserve(el);
          if (el.dataset.glide !== "slide") removed.push({ el, parent: rec.target, next: rec.nextSibling, spot });
        }
      }
    }

    // Nothing here and nothing gone: nothing to measure (most messages have no reactions).
    if (!els.length && !removed.length && !ghosts.size) return;
    const still = reducedMotion();
    const glides = new Map(els.map((el) => [el, glideOf(el)] as const));
    const rectsBefore = boxes();

    // Where each showed just before this change: its layout then, moved by any glide it's in now.
    const before = new Map<HTMLElement, { in: Element; box: Box }>();
    for (const el of els) {
      const spot = spots.get(el);
      if (spot) before.set(el, { in: spot.in, box: showing(spot.frame, glides.get(el) ?? null) });
    }
    const leaving = els.filter((el) => stateOf(el) === "exiting" && el.dataset.glide !== "slide");
    for (const el of ghosts) if (!el.isConnected) ghosts.delete(el);
    // Back before it had gone: it goes on from where it shows.
    const back = [...ghosts].filter((el) => stateOf(el) !== "exiting");
    for (const el of back) {
      const { in: into, frame: box } = spotOf(el, rectsBefore, null);
      before.set(el, { in: into, box });
    }
    const fresh = new Set(els.filter((el) => !spots.has(el) && stateOf(el) !== "exiting"));

    // Nothing came or went: only see whether anything moved; if not, leave what's moving alone.
    if (!leaving.length && !back.length && !fresh.size && !removed.length) {
      const now = new Map(els.map((el) => [el, spotOf(el, rectsBefore, glides.get(el) ?? null)] as const));
      const moved = els.some((el) => {
        const was = spots.get(el);
        const is = now.get(el)!;
        return !was || was.in !== is.in || differs(was.frame, is.frame);
      });
      if (!moved) {
        remember(now);
        return;
      }
    }

    // Leaving: placed where it showed (in its frame), read before anything moves.
    const lifting = leaving.map((el) => {
      const was = before.get(el);
      if (was) return { ghost: el, in: was.in, box: was.box };
      const spot = spotOf(el, rectsBefore, glides.get(el) ?? null);
      return { ghost: el, in: spot.in, box: spot.frame };
    });

    // Leaving: out of the flow where it showed, so the rest close over its place.
    for (const { ghost, box } of lifting) {
      ghosts.add(ghost);
      cancel(ghost, MOVE_ID);
      lift(ghost, box);
    }
    for (const el of back) {
      ghosts.delete(el);
      cancel(el, FADE_ID);
      unlift(el);
    }
    // Removed: a copy stands in where it was, in its container if that's still here.
    const copies = removed.map(({ el, parent, next, spot }) => {
      const copy = copyOf(el, still);
      parent.insertBefore(copy, next && next.parentNode === parent ? next : null);
      lift(copy, spot.frame);
      const inFrame = spot.in.isConnected && root.contains(spot.in);
      return { ghost: copy, in: inFrame ? spot.in : root, box: inFrame ? spot.frame : spot.root };
    });

    // Where everything is now (one layout; the glides read above are where they were, still), and
    // where the lifted ones go in their positioned parent.
    const rectOf = boxes();
    const live = tracked();
    const after = new Map(live.map((el) => [el, spotOf(el, rectOf, glides.get(el) ?? null)] as const));
    const placed = [...lifting, ...copies].map(({ ghost, in: base, box }) => {
      const at = onScreen(box, base, rectOf(base));
      const cb = (ghost.offsetParent as HTMLElement | null) ?? root;
      const r = rectOf(cb);
      const isolated = !!ghost.parentElement && getComputedStyle(ghost.parentElement).isolation === "isolate";
      return { ghost, left: at.left - r.left - cb.clientLeft + cb.scrollLeft, top: at.top - r.top - cb.clientTop + cb.scrollTop, isolated };
    });

    // Then the motion: everything at once, on one duration and curve.
    for (const { ghost, left, top, isolated } of placed) {
      ghost.style.left = `${left}px`;
      ghost.style.top = `${top}px`;
      if (isolated) ghost.style.zIndex = "-1";
    }
    const timing: KeyframeAnimationOptions = motion === "fade" ? { ...FLOW_FADE.move } : { ...MOVE };
    for (const el of live) {
      const was = before.get(el);
      const now = after.get(el)!;
      if (was && was.in === now.in) {
        // Still bound for the same place: a glide on its way there goes on as it was.
        const spot = spots.get(el);
        if (glides.get(el) && spot && !differs(spot.frame, now.frame)) continue;
        cancel(el, MOVE_ID);
        const frames = still ? null : travel(was.box, now.frame, el.dataset.glide === "scale", anchor);
        if (frames) el.animate({ transform: frames }, timing).id = MOVE_ID;
        continue;
      }
      if (!fresh.has(el) || el.dataset.glide === "slide") continue;
      if (still) {
        fadeIn(el, motion === "fade" ? { ...FLOW_FADE.fadeIn, duration: 90, delay: 0 } : { duration: REDUCED_MS, easing: "linear", fill: "backwards" });
        continue;
      }
      if (motion === "fade") {
        el.animate({ transform: [`translate(0px, ${FLOW_FADE.rise}px)`, "translate(0px, 0px)"] }, timing).id = MOVE_ID;
        fadeIn(el, FLOW_FADE.fadeIn);
        continue;
      }
      el.animate(...arrival(motion)).id = FADE_ID;
    }
    for (const { ghost } of lifting) goOut(ghost, still);
    for (const { ghost } of copies) goOut(ghost, still, () => ghost.remove());

    remember(after);
  }

  const observer = new MutationObserver((records) => {
    pass(records);
    // Drop what the pass itself changed (copies going in).
    observer.takeRecords();
  });
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ["data-state", "data-glide"] });

  // Resizing and scrolling move things without a change to animate: look again.
  const relook = () => look();
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(relook) : null;
  resize?.observe(root);
  root.addEventListener("scroll", relook, { capture: true, passive: true });
  // A video's tracks, as it starts playing them (media events don't bubble; they're caught on the way down).
  const onMedia = (e: Event) => {
    if (e.target instanceof HTMLVideoElement) keepTracks(e.target);
  };
  root.addEventListener("loadeddata", onMedia, true);
  root.addEventListener("playing", onMedia, true);
  // With nothing tracked yet there is nothing to measure; otherwise the first resize report looks,
  // after layout, so mounting doesn't lay the page out early.
  if (!resize || !root.querySelector(TRACKED)) look();

  return () => {
    observer.disconnect();
    resize?.disconnect();
    root.removeEventListener("scroll", relook, { capture: true });
    root.removeEventListener("loadeddata", onMedia, true);
    root.removeEventListener("playing", onMedia, true);
    delete root.dataset.glideFlow;
  };
}
