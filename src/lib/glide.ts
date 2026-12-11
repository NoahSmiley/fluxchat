import { DURATION, EASE_ENTER, EASE_EXIT, exitMs, POP_IN, POP_TIMING, REDUCED_MS, reducedMotion, SCALE, TRAVEL } from "./motion.js";

/**
 * Glide: the sidebar's comings and goings, moved by the compositor.
 *
 * Rooms, the people in them, "Create room" and the voice panel come and go as calls start and
 * end. Animating their height lays the sidebar out again every frame on the page's main thread,
 * which is at its busiest just then (joining or leaving a call) and draws at 60 Hz at best, so the
 * motion stutters. Glide animates transform and opacity only, which the compositor runs on its
 * own at the display's rate (120 Hz on a ProMotion screen) however busy the page is.
 *
 * It works after the fact (FLIP). The DOM changes at once to where things end up; before the
 * browser paints, every element marked `data-glide` that moved is put back where it was with a
 * transform and animated home. Everything in one change moves on one duration and curve, so the
 * pieces move as one.
 * - Moved: slides from where it was, also from wherever an earlier glide had it mid-flight.
 * - New: moves the way the stack beneath it moves, or drops into place from 10px above where
 *   nothing beneath moves; opacity rides along for the first 40%.
 * - The bottom of a stack, as the voice panel comes or goes beneath it, slides without fading:
 *   a new last room rides up from the sidebar's bottom edge behind the rising panel and covers
 *   "Create room"; a leaving one rides down out of it behind the falling panel and uncovers it. New elements whose `[data-glide-scope]` is new too (a sidebar that just
 *   mounted) appear as they are, and so do the insides of a new element (they come with it).
 * - Leaving (`data-state="exiting"`, kept by AnimatedList, or just removed from the DOM): lifted
 *   out of the flow where it was, so the rest close over it, and slid back up 10px there under
 *   them, the way rows arrive, fading only over the last half (on the leaving timing).
 * - Leaving elements outside a clip move the way the stack beneath them moves as they go (most
 *   often they stay where they were), even inside something moving.
 * - `data-glide="panel"`: slides in from below and back out (its container clips it).
 * - `data-glide="pop"`: a small part of a row (a room's faces) pops in where it is, 0.6 to 1.05
 *   to 1, and shrinks away.
 * - A `.glide-frame` directly in a moved element (a room card's surface) stretches with the
 *   element's height in three pieces, so its rounded corners and border keep their shape. The
 *   `.glide-clip` after it follows the surface's bottom edge, cutting off what's inside there:
 *   rows leaving a card ride with it and are cut off at its edge rather than held still.
 */

// The motion itself is the app's (src/lib/motion.ts, docs/MOTION.md): rows arrive on the arriving
// timing and leave on the leaving one, and nothing in the sidebar just fades.

/** How long a move takes. Lists that keep leaving items for a while keep them at least this long. */
export const GLIDE_MS = DURATION.enter;
/** Quick off the mark and settling: the app's arriving curve, for everything that moves in a change. */
export const MOVE_EASING = EASE_ENTER;
/** Opacity rides along with a row dropping in, there by 40% of the way. */
const FADE_IN: KeyframeAnimationOptions = { duration: Math.round(GLIDE_MS * 0.4), easing: EASE_ENTER, fill: "backwards" };
/** A row leaving slides back up the way rows arrive, on the leaving timing, fading only at the end. */
const SLIDE_OUT: KeyframeAnimationOptions = { duration: exitMs(GLIDE_MS), easing: EASE_EXIT, fill: "forwards" };
/** Under reduced motion nothing travels, and what arrives crossfades in a frame. */
const STILL_IN: KeyframeAnimationOptions = { duration: REDUCED_MS, easing: "linear", fill: "backwards" };
/** How far a new row drops in from (above its place), and a leaving one slides back up, in px. */
export const DROP = TRAVEL.list;

/**
 * The voice panel's handoff with the call's controls. When the panel comes or goes (you open your
 * room or look elsewhere, join or leave), everything in that change moves on this, and the call's
 * control tray rises into the main view on it in the same frame (handIn): the controls leave one
 * edge as they arrive at the other. The main view changes at once, so this starts moving at once
 * and settles, rather than easing in a beat behind it. The stylesheet has it as --dur-handoff and
 * --ease-handoff (base.css), which the toast stack moves on.
 */
export const HANDOFF = { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" } as const;

/**
 * Raises `el` into place from below the bottom edge of `frame`, which clips it, on HANDOFF: the
 * call's control tray as the call view opens. Under reduced motion it crossfades in a frame.
 */
export function handIn(el: HTMLElement, frame: HTMLElement): void {
  if (typeof el.animate !== "function") return;
  if (reducedMotion()) {
    el.animate({ opacity: [0, 1] }, { duration: REDUCED_MS, easing: "linear" }).id = FADE_ID;
    return;
  }
  const below = frame.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
  if (below < 0.5) return;
  el.animate({ transform: [`translateY(${below}px)`, "translateY(0)"] }, HANDOFF).id = MOVE_ID;
}

/** A move's duration and curve. */
interface Motion { duration: number; easing: string }
const SLIDE: Motion = { duration: GLIDE_MS, easing: MOVE_EASING };

const TRACKED = "[data-glide]";
/** A root flow mode moves (src/lib/glideFlow.ts), which marks it so. */
const FLOW = "[data-glide-flow]";
const SCOPE = "[data-glide-scope]";
export const MOVE_ID = "glide-move";
export const FADE_ID = "glide-fade";

interface Box { top: number; left: number; width: number; height: number }
/** A layout rect as a Box, `up` px lower than where it shows. */
const box = (r: DOMRect, up = 0): Box => ({ top: r.top - up, left: r.left, width: r.width, height: r.height });

/** The vertical offset a running glide has `el` at now. */
export function liftOf(el: Element): number {
  const t = getComputedStyle(el).transform;
  return !t || t === "none" ? 0 : new DOMMatrixReadOnly(t).m42;
}

function stateOf(el: HTMLElement): string | undefined {
  return el.closest<HTMLElement>("[data-state]")?.dataset.state;
}

function cancel(el: Element, id: string) {
  for (const a of el.getAnimations()) if (a.id === id) a.cancel();
}

/** Installs Glide on `root`; returns its removal. A no-op where the page can't animate (tests). */
export function glide(root: HTMLElement): () => void {
  if (typeof root.animate !== "function" || typeof MutationObserver === "undefined") return () => {};

  /** Each tracked element's layout box (without glides) at the last look. */
  let boxes = new WeakMap<HTMLElement, Box>();
  /** The height of each tracked element's frame at the last look. */
  let frames = new WeakMap<HTMLElement, number>();
  let scopes = new WeakSet<Element>();
  /** Where each scope's bottom edge was at the last look. */
  let scopeBottoms = new WeakMap<Element, number>();
  /** Leaving elements, lifted out of the flow and fading or sliding away. */
  const ghosts = new Set<HTMLElement>();

  const isGhost = (el: Element) => {
    for (let n: Element | null = el; n && n !== root; n = n.parentElement) {
      if (ghosts.has(n as HTMLElement) || (n as HTMLElement).dataset?.glideGhost !== undefined) return true;
    }
    return false;
  };
  // What a flow inside it moves (src/lib/glideFlow.ts: the channels, the conversations) is the flow's.
  const tracked = () => [...root.querySelectorAll<HTMLElement>(TRACKED)].filter((el) => !isGhost(el) && !el.parentElement?.closest(FLOW));
  /** Tracked elements around `el`, nearest first. */
  const ancestors = (el: Element) => {
    const out: HTMLElement[] = [];
    for (let a = el.parentElement?.closest<HTMLElement>(TRACKED); a && root.contains(a); a = a.parentElement?.closest<HTMLElement>(TRACKED)) out.push(a);
    return out;
  };

  function look() {
    const els = tracked();
    const lift = new Map(els.map((el) => [el, liftOf(el)]));
    boxes = new WeakMap();
    for (const el of els) boxes.set(el, box(el.getBoundingClientRect(), [el, ...ancestors(el)].reduce((s, a) => s + (lift.get(a) ?? 0), 0)));
    remember(els);
  }

  function remember(els: HTMLElement[]) {
    frames = new WeakMap();
    for (const el of els) {
      const f = frameOf(el);
      if (f) frames.set(el, f.offsetHeight);
    }
    scopes = new WeakSet(root.querySelectorAll(SCOPE));
    scopeBottoms = new WeakMap();
    for (const scope of root.querySelectorAll(SCOPE)) scopeBottoms.set(scope, scope.getBoundingClientRect().bottom);
  }

  /** Puts a lifted element where it was on screen, inside its positioned parent. */
  function place(ghost: HTMLElement, was: Box, shift: number) {
    const cb = (ghost.offsetParent as HTMLElement | null) ?? root;
    const r = cb.getBoundingClientRect();
    ghost.style.top = `${was.top - shift - r.top - cb.clientTop + cb.scrollTop}px`;
    ghost.style.left = `${was.left - r.left - cb.clientLeft + cb.scrollLeft}px`;
  }

  function lift(el: HTMLElement) {
    // Its width in the flow, read before it leaves it (out of the flow it would shrink to fit).
    const width = el.getBoundingClientRect().width;
    el.style.position = "absolute";
    el.style.width = `${width}px`;
    el.style.margin = "0";
    el.style.pointerEvents = "none";
  }

  function unlift(el: HTMLElement) {
    for (const p of ["position", "width", "margin", "pointerEvents", "zIndex", "top", "left"] as const) el.style[p] = "";
  }

  /**
   * A leaving element's own way out, where it is held: back up the way rows drop in (a pop shrinks
   * away). It moves the `translate` and `scale` properties, so it adds to the stack's move of it
   * (on `transform`) rather than replacing it.
   */
  function slideOut(el: HTMLElement, onDone?: () => void) {
    if (reducedMotion()) {
      el.style.visibility = "hidden";
      onDone?.();
      return;
    }
    const opacity = getComputedStyle(el).opacity || "1";
    const a = el.dataset.glide === "pop" || el.dataset.glideKind === "pop"
      ? el.animate([{ scale: "1", opacity }, { scale: String(SCALE.pop), opacity: "0" }], SLIDE_OUT)
      : el.animate([{ translate: "0px 0px", opacity }, { opacity, offset: 0.5 }, { translate: `0px ${-DROP}px`, opacity: "0" }], SLIDE_OUT);
    a.id = FADE_ID;
    if (onDone) a.onfinish = onDone;
  }

  /** Stretches the frame of `el` from `fromH` to its height now. */
  function stretch(frame: HTMLElement, fromH: number, toH: number, motion: Motion) {
    const [top, mid, bottom] = frame.children as unknown as HTMLElement[];
    if (!top || !mid || !bottom) return;
    const r = top.offsetHeight;
    const timing: KeyframeAnimationOptions = { ...motion };
    const midTo = Math.max(1, toH - 2 * r);
    const m = mid.animate({ transform: [`scaleY(${Math.max(0, fromH - 2 * r) / midTo})`, "scaleY(1)"] }, timing);
    const b = bottom.animate({ transform: [`translateY(${fromH - toH}px)`, "translateY(0)"] }, timing);
    m.id = b.id = MOVE_ID;
    // The clip's bottom edge goes with the surface's; what's inside it stays put.
    const clip = clipOf(frame);
    const inner = clip?.firstElementChild;
    if (!clip || !inner) return;
    clip.style.overflow = "hidden";
    const c = clip.animate({ transform: [`translateY(${fromH - toH}px)`, "translateY(0)"] }, timing);
    const i = inner.animate({ transform: [`translateY(${toH - fromH}px)`, "translateY(0)"] }, timing);
    c.id = i.id = MOVE_ID;
    c.onfinish = () => { clip.style.overflow = ""; };
  }

  const clipOf = (frame: HTMLElement) => {
    const next = frame.nextElementSibling;
    return next instanceof HTMLElement && next.classList.contains("glide-clip") ? next : null;
  };

  /** Stops a frame's stretch (and its clip's), leaving it at rest. */
  function stopStretch(frame: HTMLElement) {
    for (const piece of frame.children) cancel(piece, MOVE_ID);
    const clip = clipOf(frame);
    if (!clip) return;
    cancel(clip, MOVE_ID);
    if (clip.firstElementChild) cancel(clip.firstElementChild, MOVE_ID);
    clip.style.overflow = "";
  }

  /** The height a frame shows now, mid-stretch or not. */
  function frameHeight(frame: HTMLElement, layoutH: number) {
    const bottom = frame.children[2];
    return bottom ? layoutH + liftOf(bottom) : layoutH;
  }

  const frameOf = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLElement>(".glide-frame")].find((f) => f.parentElement?.closest(TRACKED) === el);

  function pass(records: MutationRecord[]) {
    const els = tracked();
    const lifts = new Map(els.map((el) => [el, liftOf(el)]));
    const up = (el: HTMLElement) => [el, ...ancestors(el)].reduce((s, a) => s + (lifts.get(a) ?? 0), 0);

    // Where each was on screen just before this change.
    const before = new Map<HTMLElement, Box>();
    for (const el of els) {
      const b = boxes.get(el);
      if (b) before.set(el, { ...b, top: b.top + up(el) });
    }
    const frameWas = new Map<HTMLElement, number>();
    for (const el of els) {
      const f = frameOf(el);
      const h = frames.get(el);
      if (f && h !== undefined) frameWas.set(el, frameHeight(f, h));
    }

    const leaving = els.filter((el) => stateOf(el) === "exiting");
    const back = [...ghosts].filter((el) => el.isConnected && stateOf(el) !== "exiting");
    const backWas = new Map(back.map((el) => [el, box(el.getBoundingClientRect())] as const));
    const fresh = els.filter((el) => !boxes.has(el) && stateOf(el) !== "exiting");

    // Tracked elements that were simply removed, outermost only, with where they were.
    const removed: { el: HTMLElement; parent: Node; next: Node | null; was: Box }[] = [];
    for (const rec of records) {
      // Only from inside a scope that's still here: a whole sidebar swapped out just goes.
      if (!rec.target.isConnected || !(rec.target as Element).closest?.(SCOPE)) continue;
      for (const node of rec.removedNodes) {
        if (!(node instanceof HTMLElement) || node.dataset.glideGhost !== undefined) continue;
        const found = [...(node.matches(TRACKED) ? [node] : []), ...node.querySelectorAll<HTMLElement>(TRACKED)];
        for (const el of found) {
          const b = boxes.get(el);
          if (!b || ghosts.has(el) || found.some((o) => o !== el && o.contains(el))) continue;
          const host = (rec.target as Element).closest<HTMLElement>(TRACKED);
          const shift = host && root.contains(host) ? up(host) : 0;
          removed.push({ el, parent: rec.target, next: rec.nextSibling, was: { ...b, top: b.top + shift } });
        }
      }
    }
    for (const el of ghosts) if (!el.isConnected) ghosts.delete(el);

    const moved = els.some((el) => {
      const b = boxes.get(el);
      if (!b) return false;
      const r = el.getBoundingClientRect();
      return Math.abs(r.top - up(el) - b.top) > 0.5 || Math.abs(r.height - b.height) > 0.5;
    });
    if (!moved && !fresh.length && !back.length && !removed.length && !leaving.some((el) => !ghosts.has(el))) return;

    const still = reducedMotion();
    // The voice panel coming, going or coming back makes this the handoff with the call's
    // controls: everything in it moves on HANDOFF, as the tray does in the main view.
    const handoff = [...fresh, ...back, ...leaving.filter((el) => !ghosts.has(el))].some((el) => el.dataset.glide === "panel");
    const motion: Motion = handoff ? HANDOFF : SLIDE;

    // From here everything is measured at rest.
    for (const el of els) {
      if (!ghosts.has(el)) cancel(el, MOVE_ID);
      const f = frameOf(el);
      if (f) stopStretch(f);
    }

    // Leaving: out of the flow, so the rest move up into its place.
    const lifted: HTMLElement[] = [];
    for (const el of leaving) {
      if (ghosts.has(el)) continue;
      ghosts.add(el);
      if (el.dataset.glide !== "panel") {
        lift(el);
        lifted.push(el);
      }
    }
    // Back before it had gone: into the flow again, from where it shows now.
    for (const el of back) {
      ghosts.delete(el);
      cancel(el, FADE_ID);
      cancel(el, MOVE_ID);
      el.style.visibility = "";
      if (el.dataset.glide !== "panel") unlift(el);
      before.set(el, backWas.get(el)!);
    }
    // Removed outright: a copy stands in where it was, and fades.
    const copies = removed.map(({ el, parent, next, was }) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.dataset.glideGhost = "";
      if (el.dataset.glide === "pop") copy.dataset.glideKind = "pop";
      delete copy.dataset.glide;
      for (const t of copy.querySelectorAll<HTMLElement>(TRACKED)) delete t.dataset.glide;
      parent.insertBefore(copy, next && next.parentNode === parent ? next : null);
      lift(copy);
      copy.style.width = `${was.width}px`;
      return { copy, was };
    });

    const live = tracked();
    const after = new Map(live.map((el) => [el, el.getBoundingClientRect()]));

    // Each element's starting offset, outermost first (querySelectorAll is in document order).
    const start = new Map<HTMLElement, number>();
    const fromAbove = (el: Element) => ancestors(el).reduce((s, a) => s + (start.get(a) ?? 0), 0);
    const entering: HTMLElement[] = [];
    for (const el of live) {
      const was = before.get(el);
      if (was) {
        start.set(el, still ? 0 : was.top - after.get(el)!.top - fromAbove(el));
        continue;
      }
      const scope = el.closest(SCOPE) ?? root;
      if (scope !== root && !scopes.has(scope)) continue;
      // The insides of a new element come with it.
      if (ancestors(el).some((a) => entering.includes(a))) continue;
      entering.push(el);
    }

    // How the stack beneath an element moves: as the next element below it that stays, or, for the
    // last thing in a scope, as the scope's bottom edge (the voice panel's room appearing under the
    // rooms moves it up). New and leaving elements go with it, so the stack moves as one piece.
    const scopeShift = (el: Element) => {
      const scope = el.closest(SCOPE);
      const was = scope ? scopeBottoms.get(scope) : undefined;
      return scope && was !== undefined ? was - scope.getBoundingClientRect().bottom : 0;
    };
    const drift = (el: HTMLElement): number => {
      if (still) return 0;
      for (let n = el.nextElementSibling; n; n = n.nextElementSibling) {
        if (n instanceof HTMLElement && n.matches(TRACKED) && !ghosts.has(n) && n.dataset.glideGhost === undefined) {
          return start.get(n) ?? 0;
        }
      }
      return ancestors(el).length > 0 ? 0 : scopeShift(el);
    };
    // The bottom of the stack, when the voice panel comes or goes beneath it, slides rather than
    // fades: whatever is last in its scope rides in from the sidebar's bottom edge behind the
    // rising panel, or out of it behind the falling one, and what it covers or uncovers ("Create
    // room") just stays underneath. Nothing there fades, so nothing shows twice.
    const rootBottom = root.getBoundingClientRect().bottom;
    /** How the scope's bottom moved, for the last element in its scope; null for any other. */
    const sweepOf = (el: HTMLElement): number | null => {
      if (still || ancestors(el).length > 0) return null;
      for (let n = el.nextElementSibling; n; n = n.nextElementSibling) {
        if (n instanceof HTMLElement && n.matches(TRACKED) && !ghosts.has(n) && n.dataset.glideGhost === undefined) return null;
      }
      const sweep = scopeShift(el);
      return Math.abs(sweep) >= 0.5 ? sweep : null;
    };
    const carried = new Set<HTMLElement>();
    const unfaded = new Set<HTMLElement>();
    // Bottom up, so a new element above another new one goes with it.
    for (const el of [...entering].reverse()) {
      const kind = el.dataset.glide;
      const sweep = kind === "panel" || kind === "pop" ? null : sweepOf(el);
      if (still || kind === "pop") start.set(el, 0);
      else if (kind === "panel") start.set(el, after.get(el)!.height);
      else if (sweep !== null) {
        // Rising: up from the bottom edge. Falling: uncovered where it is.
        unfaded.add(el);
        start.set(el, sweep > 0 ? rootBottom - after.get(el)!.top : 0);
      } else {
        const d = drift(el);
        if (Math.abs(d) >= 0.5) carried.add(el);
        // Carried in by the stack beneath it, or dropping into place from just above it.
        start.set(el, carried.has(el) ? d : -DROP);
      }
    }

    // A leaving element sits in something that may be moving. It goes the way the stack beneath it
    // goes, which most often is nowhere: it fades where it was, under whatever takes its place.
    const hold = (el: HTMLElement, was: Box) => {
      const shift = fromAbove(el);
      place(el, was, shift);
      // Inside a clip it rides with what holds it, and the clip's edge takes it away.
      if (el.parentElement?.closest(".glide-clip-inner")) return;
      const sweep = sweepOf(el);
      if (sweep !== null) unfaded.add(el);
      // Falling: out at the bottom edge, over what it uncovers. Otherwise under what arrives (its
      // scope isolates the stacking); rising, the stack covers it where it is.
      if (sweep === null || sweep > 0) el.style.zIndex = "-1";
      const to = sweep !== null && sweep < 0 ? shift + rootBottom - was.top : sweep !== null ? shift : shift - drift(el);
      if (!still && Math.abs(to) >= 0.5) {
        el.animate({ transform: ["translateY(0)", `translateY(${to}px)`] }, { ...motion, fill: "forwards" }).id = MOVE_ID;
      }
    };
    for (const el of lifted) hold(el, before.get(el)!);
    for (const { copy, was } of copies) hold(copy, was);

    const timing: KeyframeAnimationOptions = { ...motion };
    for (const [el, from] of start) {
      if (Math.abs(from) < 0.5) continue;
      el.animate({ transform: [`translateY(${from}px)`, "translateY(0)"] }, timing).id = MOVE_ID;
    }
    for (const el of entering) {
      if (el.dataset.glide === "panel" && !still) continue;
      // Under reduced motion nothing moves, and what arrives crossfades in a frame (docs/MOTION.md).
      if (unfaded.has(el)) continue;
      if (still) el.animate({ opacity: [0, 1] }, STILL_IN).id = FADE_ID;
      else if (el.dataset.glide === "pop") el.animate(POP_IN, POP_TIMING).id = FADE_ID;
      else el.animate({ opacity: [0, 1] }, FADE_IN).id = FADE_ID;
    }
    if (!still) {
      for (const el of live) {
        const was = frameWas.get(el);
        const f = frameOf(el);
        if (!f || was === undefined) continue;
        const now = f.offsetHeight;
        if (Math.abs(was - now) > 0.5) stretch(f, was, now, motion);
      }
    }

    for (const el of lifted) if (!unfaded.has(el)) slideOut(el);
    for (const { copy } of copies) {
      if (unfaded.has(copy)) setTimeout(() => copy.remove(), motion.duration);
      else slideOut(copy, () => copy.remove());
    }
    for (const el of leaving) {
      if (el.dataset.glide !== "panel" || !ghosts.has(el) || el.getAnimations().some((a) => a.id === MOVE_ID)) continue;
      if (reducedMotion()) {
        el.style.visibility = "hidden";
        continue;
      }
      el.animate(
        { transform: [`translateY(${lifts.get(el) ?? 0}px)`, `translateY(${el.offsetHeight}px)`] },
        { ...motion, fill: "forwards" },
      ).id = MOVE_ID;
    }

    boxes = new WeakMap();
    for (const el of live) boxes.set(el, box(after.get(el)!));
    remember(live);
  }

  const observer = new MutationObserver((records) => {
    pass(records);
    // Drop what the pass itself changed (lifting, copies).
    observer.takeRecords();
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "data-glide"] });

  // Scrolling and resizing move things without a change to animate: look again.
  const relook = () => look();
  root.addEventListener("scroll", relook, { capture: true, passive: true });
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(relook) : null;
  resize?.observe(root);
  look();

  return () => {
    observer.disconnect();
    resize?.disconnect();
    root.removeEventListener("scroll", relook, { capture: true });
  };
}
