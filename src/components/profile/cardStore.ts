import type { PointerEvent as ReactPointerEvent, MouseEvent as ReactMouseEvent } from "react";
import { create } from "zustand";
import type { Align, Side } from "@/components/ui/index.js";

/**
 * Whose name a card shows: "server" where the server shows the person (their nickname there, their
 * role, admins' actions), "account" in direct messages and on your own settings (the username).
 */
export type ProfileScope = "server" | "account";

export interface ProfileTarget {
  userId: string;
  /** The avatar (or name) it hangs from. */
  anchor: HTMLElement;
  scope: ProfileScope;
  side?: Side;
  align?: Align;
  /** Its distance from the anchor, 8px by default. */
  offset?: number;
}

interface ProfileCardState {
  /** The one card open in the app, if any. */
  open: ProfileTarget | null;
  /** Opened by a click (or used since): it stays until dismissed, not when the pointer leaves. */
  pinned: boolean;
}

/**
 * The profile card (ProfileCardHost): one at a time, for the whole app. Pointing at an avatar opens
 * it after a short delay and leaving closes it, with a moment to reach the card; once one is open,
 * pointing at the next avatar switches at once. A click pins it open, and a second click on the
 * same avatar closes it.
 */
export const useProfileCard = create<ProfileCardState>(() => ({ open: null, pinned: false }));

/** How long the pointer rests on an avatar before its card opens. */
export const HOVER_OPEN_MS = 450;
/** How long a hover card waits after the pointer leaves, so it can cross the gap into the card. */
export const HOVER_CLOSE_MS = 200;

let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

function clearTimers() {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
  openTimer = closeTimer = undefined;
}

const sameTarget = (a: ProfileTarget | null, b: ProfileTarget) => !!a && a.userId === b.userId && a.anchor === b.anchor;

/**
 * Something else floats over the app (a menu, a picker, another popover) that the avatar isn't in:
 * pointing doesn't open a card over it. An avatar inside one (a pinned message) still opens its card.
 */
function busy(anchor: HTMLElement): boolean {
  const layers = document.querySelectorAll('.ui-layer[data-ui-layer="dropdown"], .ui-layer[data-ui-layer="popover"]');
  return [...layers].some((layer) => !layer.contains(anchor));
}

export function closeProfileCard() {
  clearTimers();
  if (useProfileCard.getState().open) useProfileCard.setState({ open: null, pinned: false });
}

/** The pointer came to rest on an avatar. */
export function hoverProfile(target: ProfileTarget) {
  clearTimeout(closeTimer);
  const { open, pinned } = useProfileCard.getState();
  // A pinned card stays put; pointing elsewhere doesn't replace it.
  if (pinned) return;
  if (open) {
    if (!sameTarget(open, target)) useProfileCard.setState({ open: target });
    return;
  }
  if (busy(target.anchor)) return;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => {
    openTimer = undefined;
    if (!target.anchor.isConnected || useProfileCard.getState().open) return;
    useProfileCard.setState({ open: target, pinned: false });
  }, HOVER_OPEN_MS);
}

/** The pointer left the avatar, or the card: a card opened by pointing closes shortly after. */
export function leaveProfile() {
  clearTimeout(openTimer);
  openTimer = undefined;
  const { open, pinned } = useProfileCard.getState();
  if (!open || pinned) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(closeProfileCard, HOVER_CLOSE_MS);
}

/** The pointer reached the card: it stays while the pointer is on it. */
export function holdProfile() {
  clearTimeout(closeTimer);
  closeTimer = undefined;
}

/** Someone used the card (pressed in it, opened its menu): it stays until dismissed. */
export function pinProfile() {
  clearTimers();
  if (useProfileCard.getState().open) useProfileCard.setState({ pinned: true });
}

/** A click on the avatar: its card, pinned; a second click on a pinned one closes it. */
export function toggleProfile(target: ProfileTarget) {
  clearTimers();
  const { open, pinned } = useProfileCard.getState();
  if (sameTarget(open, target) && pinned) closeProfileCard();
  else useProfileCard.setState({ open: target, pinned: true });
}

type Place = Pick<ProfileTarget, "side" | "align" | "offset"> & {
  /** What the card hangs from, when not the element itself (a whole row, past its icons). */
  anchor?: () => HTMLElement | null;
};

/**
 * What an avatar (or a name) spreads on itself to open its owner's card: pointing rests to open
 * it, a click pins it. Touch doesn't point, so it only clicks.
 */
export function profileTrigger(userId: string | null | undefined, scope: ProfileScope, { anchor, ...place }: Place = {}) {
  if (!userId) return {};
  const target = (el: HTMLElement): ProfileTarget => ({ userId, anchor: anchor?.() ?? el, scope, ...place });
  return {
    onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.pointerType !== "touch") hoverProfile(target(e.currentTarget));
    },
    onPointerLeave: () => leaveProfile(),
    onClick: (e: ReactMouseEvent<HTMLElement>) => toggleProfile(target(e.currentTarget)),
  };
}
