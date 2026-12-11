/**
 * Flux's motion language in numbers (docs/MOTION.md). The stylesheet has the same as tokens
 * (src/styles/base.css, kept equal by a test), and the iPhone app mirrors them: the same
 * directions and distances in points, with springs of about the same speed.
 *
 * Content never just fades. What appears slides in from where it comes from, and what goes slides
 * out the way it leaves; opacity rides along for the first and last few pixels. Leaving takes 70%
 * of arriving, on a curve that speeds up as it goes.
 */

/** Arriving and moving: quick off the mark, settling without a long tail. CSS: --ease-out. */
export const EASE_ENTER = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** Leaving: starts gently and speeds away. CSS: --ease-in. */
export const EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";

/** How long arriving takes, in ms. CSS: --dur-2, --dur-3, --dur-move, --dur-panel. */
export const DURATION = {
  /** Menus, popovers, tooltips, toggles, badges, icon swaps, counts. */
  small: 150,
  /** Dialogs, toasts, rows, messages, trays, tab content. */
  enter: 200,
  /** A large move: a face crossing the call's stage. */
  move: 240,
  /** Big panels from their edge (the thread panel). */
  panel: 260,
} as const;

/** Leaving takes this share of arriving. CSS: --dur-*-exit. */
export const EXIT_RATIO = 0.7;

/** How long leaving takes after an arrival of `enter` ms. */
export const exitMs = (enter: number) => Math.round(enter * EXIT_RATIO);

/**
 * How far things travel, in px (points on the phone). CSS: --travel-sm, --travel-md, --travel-lg,
 * --travel-tab; panels and toasts travel their own width (--travel-panel).
 */
export const TRAVEL = {
  /** Menus, popovers, tooltips, profile cards: away from their anchor. */
  anchor: 6,
  /** Lists and trays: new messages and faces rise, sidebar rows drop in, composer trays rise. */
  list: 12,
  /** Dialogs rise. */
  dialog: 14,
  /** Switching sibling tabs: the new one comes in from its side, the old one goes the other way. */
  tab: 32,
} as const;

/** Scales things grow from. CSS: --pop-scale, --sheet-scale, --badge-from, --badge-peak. */
export const SCALE = {
  /** Menus, popovers, tooltips, profile cards, from their anchor. */
  anchor: 0.97,
  /** Dialogs, from their center (and a stream arriving on the call's stage). */
  sheet: 0.98,
  /** Badges, chips and faces pop from this... */
  pop: 0.6,
  /** ...past this, and settle at 1. */
  popPeak: 1.05,
} as const;

/**
 * A pop as Web Animations keyframes, eased piece by piece like the stylesheet's ui-pop-in: from
 * 0.6 up past 1.05 by 65% of the way, settling at 1, opacity there by 40%. It moves the `scale`
 * property, so it adds to a move on `transform`. Run it on linear timing (POP_TIMING).
 */
export const POP_IN: Keyframe[] = [
  { scale: String(SCALE.pop), opacity: 0, easing: EASE_ENTER },
  { opacity: 1, offset: 0.4, easing: EASE_ENTER },
  { scale: String(SCALE.popPeak), offset: 0.65, easing: EASE_ENTER },
  { scale: "1", opacity: 1 },
];
export const POP_TIMING: KeyframeAnimationOptions = { duration: DURATION.small, easing: "linear", fill: "backwards" };

/** An icon that swaps (mute, deafen, lock) turns this far, in degrees. CSS: --turn. */
export const ICON_TURN = 90;

/**
 * Under reduced motion nothing travels: what still animates is a crossfade of one frame. CSS: the
 * --dur-* tokens under prefers-reduced-motion.
 */
export const REDUCED_MS = 16;

/** Whether the person asked for reduced motion. */
export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
