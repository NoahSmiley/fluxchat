import { Component, createRef, type ReactNode } from "react";
import { DURATION, EASE_ENTER, EASE_EXIT, exitMs, reducedMotion, SCALE, TRAVEL } from "@/lib/motion.js";

/**
 * The call view's motion: nothing on the voice tab just fades. People slide and scale in at their
 * place on the stage while the others slide over to make room, and slide out while the rest close
 * the gap; faces resize smoothly when the headcount changes their size. When a stream starts the
 * faces travel down into the strip under it as it slides in from above, and back up onto the stage
 * as it slides away. Switching tabs slides the new one in from its side (a tab to the right comes
 * in from the right) as the old one slides out the other way.
 *
 * It works after the fact (FLIP), as Glide does (src/lib/glide.ts): React changes the DOM at once
 * to where things end up; just before, each wrapper reads where everything showed (a class
 * component's getSnapshotBeforeUpdate runs before the DOM changes), and just after it puts each
 * piece back there with a transform and animates it home. What left stays as a copy where it was,
 * out of reach, until it has slid out. Transform and opacity only; opacity rides along with a
 * slide, never on its own. Input stays live throughout. Under reduced motion nothing travels: the
 * change lands at once.
 *
 * Timing follows the app's motion language (src/lib/motion.ts): arriving 200ms on
 * cubic-bezier(0.2, 0.8, 0.2, 1), moving 240ms on the same curve (a face crossing the stage is a
 * large move), leaving 140ms on cubic-bezier(0.4, 0, 1, 1).
 */

const ENTER: KeyframeAnimationOptions = { duration: DURATION.enter, easing: EASE_ENTER, fill: "backwards" };
const MOVE: KeyframeAnimationOptions = { duration: DURATION.move, easing: EASE_ENTER };
const EXIT: KeyframeAnimationOptions = { duration: exitMs(DURATION.enter), easing: EASE_EXIT, fill: "forwards" };
/** What a face rides in and out on: up from 12px below its place, from 0.6 of its size. */
const FACE_RISE = TRAVEL.list;
const FACE_SCALE = SCALE.pop;
/** A stream slides down onto the stage from 24px above it, from 0.98 of its size. */
const STREAM_DROP = 24;
const STREAM_SCALE = SCALE.sheet;
/** How far a tab slides in from its side, and the old one out the other way. */
const TAB_TRAVEL = TRAVEL.tab;

/** The animations this file starts carry this id, so a new change can cancel them. */
export const MOTION_ID = "call-motion";
const GHOST = "data-motion-ghost";
const TAB_ORDER = ["voice", "streams", "music", "sounds"];

const canAnimate = (el: Element | null): el is HTMLElement => !!el && typeof (el as HTMLElement).animate === "function" && !reducedMotion();

function cancelMotion(el: Element) {
  for (const a of el.getAnimations()) if (a.id === MOTION_ID) a.cancel();
}

function animate(el: HTMLElement, keyframes: Keyframe[], timing: KeyframeAnimationOptions): Animation {
  const a = el.animate(keyframes, timing);
  a.id = MOTION_ID;
  return a;
}

/**
 * A copy of what just left, standing where it showed (in `root`'s box), out of reach; removed
 * once its own exit ends.
 */
function ghostOf(node: HTMLElement, root: HTMLElement, box: DOMRect): HTMLElement {
  const copy = node.cloneNode(true) as HTMLElement;
  copy.setAttribute(GHOST, "");
  copy.removeAttribute("data-motion");
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  const r = root.getBoundingClientRect();
  Object.assign(copy.style, {
    position: "absolute",
    left: `${box.left - r.left}px`,
    top: `${box.top - r.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    margin: "0",
    pointerEvents: "none",
    zIndex: "1",
  });
  root.append(copy);
  return copy;
}

/* ── The stage: faces and the stream ── */

/** Where a piece showed: its box, and for a face its avatar's (faces scale by their avatars). */
interface Shown { node: HTMLElement; kind: string; box: DOMRect; face: DOMRect | null }

const pieces = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-motion]")].filter((el) => !el.closest(`[${GHOST}]`));
const avatarOf = (el: HTMLElement) => el.querySelector(".ui-avatar")?.getBoundingClientRect() ?? null;

function measure(root: HTMLElement): Map<string, Shown> {
  return new Map(pieces(root).map((el) => [el.dataset.motionKey!, { node: el, kind: el.dataset.motion!, box: el.getBoundingClientRect(), face: avatarOf(el) }]));
}

/** A face from where it showed to where it is: it moves and scales by its avatar, so it keeps its shape. */
function moveFace(el: HTMLElement, from: Shown, box: DOMRect, face: DOMRect | null) {
  const a = from.face ?? from.box;
  const b = face ?? box;
  const scale = b.width > 0 ? a.width / b.width : 1;
  const dx = a.left + a.width / 2 - (b.left + b.width / 2);
  const dy = a.top + a.height / 2 - (b.top + b.height / 2);
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scale - 1) < 0.01) return;
  const origin = `${b.left + b.width / 2 - box.left}px ${b.top + b.height / 2 - box.top}px`;
  animate(el, [
    { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, transformOrigin: origin },
    { transform: "translate(0px, 0px) scale(1)", transformOrigin: origin },
  ], MOVE);
}

/** Where a face rides in from and out to: below its place, smaller, about its avatar's middle. */
function faceAway(el: HTMLElement, box: DOMRect, face: DOMRect | null): Keyframe {
  const b = face ?? box;
  return { transform: `translate(0px, ${FACE_RISE}px) scale(${FACE_SCALE})`, transformOrigin: `${b.left + b.width / 2 - box.left}px ${b.top + b.height / 2 - box.top}px`, opacity: 0 };
}
const streamAway: Keyframe = { transform: `translate(0px, ${-STREAM_DROP}px) scale(${STREAM_SCALE})`, transformOrigin: "50% 0", opacity: 0 };

/** Scrolling boxes would cut off what travels across them: they let it show while it moves. */
function unclip(root: HTMLElement, until: Promise<unknown>) {
  const boxes = [...root.querySelectorAll<HTMLElement>(".call-stage, .call-stage-strip")].filter((el) => el.scrollTop === 0 && el.scrollLeft === 0);
  for (const el of boxes) el.setAttribute("data-moving", "");
  void until.finally(() => {
    for (const el of boxes) el.removeAttribute("data-moving");
  });
}

function playStage(root: HTMLElement, before: Map<string, Shown>) {
  const now = pieces(root);
  for (const el of now) cancelMotion(el);
  const running: Promise<unknown>[] = [];
  for (const el of now) {
    const key = el.dataset.motionKey!;
    const box = el.getBoundingClientRect();
    const face = avatarOf(el);
    const was = before.get(key);
    if (was) {
      if (el.dataset.motion === "face") moveFace(el, was, box, face);
    } else {
      // Opacity rides along only for the first part: the rest of the way it is a slide.
      const away = el.dataset.motion === "face" ? faceAway(el, box, face) : streamAway;
      animate(el, [away, { opacity: 1, offset: 0.5 }, { transform: "translate(0px, 0px) scale(1)", transformOrigin: away.transformOrigin, opacity: 1 }], ENTER);
    }
    for (const a of el.getAnimations()) if (a.id === MOTION_ID) running.push(a.finished.catch(() => {}));
  }
  const present = new Set(now.map((el) => el.dataset.motionKey));
  for (const [key, was] of before) {
    if (present.has(key) || was.node.isConnected) continue;
    const ghost = ghostOf(was.node, root, was.box);
    const away = was.kind === "face" ? faceAway(ghost, was.box, was.face) : streamAway;
    const exit = animate(ghost, [{ transform: "translate(0px, 0px) scale(1)", transformOrigin: away.transformOrigin, opacity: 1 }, away], EXIT);
    exit.onfinish = () => ghost.remove();
    exit.oncancel = () => ghost.remove();
  }
  if (running.length) unclip(root, Promise.all(running));
}

/**
 * Wraps the voice tab's stage. `layout` names what can move there (who is on it, in order, and
 * whose stream): when it changes, everything on the stage moves from where it showed.
 */
export class StageMotion extends Component<{ layout: string; children: ReactNode }> {
  private root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(prev: { layout: string }): Map<string, Shown> | null {
    const root = this.root.current;
    return prev.layout !== this.props.layout && canAnimate(root) ? measure(root) : null;
  }

  componentDidUpdate(_prev: unknown, _state: unknown, before: Map<string, Shown> | null) {
    if (!before) return;
    // After the stage settles: a new stage or strip measures its space and takes its size in a
    // render of its own, straight after this one and before anything paints.
    queueMicrotask(() => {
      const root = this.root.current;
      if (root?.isConnected) playStage(root, before);
    });
  }

  render() {
    return <div ref={this.root} className="call-stage-motion">{this.props.children}</div>;
  }
}

/* ── The tabs ── */

interface Leaving { node: HTMLElement; box: DOMRect; dir: number }

/** The call view's body, with the open tab's panel; a new tab slides in from its side. */
export class TabMotion extends Component<{ tab: string; children: ReactNode }> {
  private root = createRef<HTMLDivElement>();

  private panel(): HTMLElement | null {
    return this.root.current?.querySelector<HTMLElement>(`:scope > .call-panel:not([${GHOST}])`) ?? null;
  }

  getSnapshotBeforeUpdate(prev: { tab: string }): Leaving | null {
    const panel = this.panel();
    if (prev.tab === this.props.tab || !canAnimate(panel)) return null;
    const dir = Math.sign(TAB_ORDER.indexOf(this.props.tab) - TAB_ORDER.indexOf(prev.tab)) || 1;
    return { node: panel, box: panel.getBoundingClientRect(), dir };
  }

  componentDidUpdate(_prev: unknown, _state: unknown, leaving: Leaving | null) {
    const root = this.root.current;
    const panel = this.panel();
    if (!leaving || !root || !panel) return;
    // The two pass each other: the old one is mostly gone before the new one shows, so they
    // never sit one over the other at full strength.
    const ghost = ghostOf(leaving.node, root, leaving.box);
    const exit = animate(ghost, [
      { transform: "translateX(0px)", opacity: 1 },
      { opacity: 0, offset: 0.7 },
      { transform: `translateX(${-leaving.dir * TAB_TRAVEL}px)`, opacity: 0 },
    ], EXIT);
    exit.onfinish = () => ghost.remove();
    exit.oncancel = () => ghost.remove();
    cancelMotion(panel);
    animate(panel, [
      { transform: `translateX(${leaving.dir * TAB_TRAVEL}px)`, opacity: 0 },
      { opacity: 0, offset: 0.2 },
      { opacity: 1, offset: 0.7 },
      { transform: "translateX(0px)", opacity: 1 },
    ], ENTER);
  }

  render() {
    return <div ref={this.root} className="call-body">{this.props.children}</div>;
  }
}
