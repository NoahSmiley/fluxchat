import { useLayoutEffect, useRef, type RefObject } from "react";
import type { Channel } from "@/types/shared.js";
import { buildTree, flattenTree } from "@/lib/channel-tree.js";
import { sideInOrder, slideIn } from "@/components/ui/index.js";

/** The text channels in the order the sidebar lists them, top to bottom. */
export function textChannelOrder(channels: Channel[]): string[] {
  return flattenTree(buildTree(channels.filter((c) => !c.isRoom && c.type !== "voice")), new Set()).map((n) => n.channel.id);
}

/**
 * Opening another conversation from a list: its messages slide in from where it sits in the list
 * relative to the one before (one further down comes up from below, one further up comes down from
 * above), a tab's travel, on the arriving timing (docs/MOTION.md). Only switches move: what opens
 * with the view lands as it is. Transform and opacity on the one element, never the rows' layout.
 */
export function useSlideOnSwitch(ref: RefObject<HTMLElement | null>, key: string | null, order: () => readonly string[]) {
  const shown = useRef(key);
  const orderRef = useRef(order);
  useLayoutEffect(() => {
    orderRef.current = order;
  });
  useLayoutEffect(() => {
    const previous = shown.current;
    shown.current = key;
    if (!previous || !key || previous === key || !ref.current) return;
    const side = sideInOrder(orderRef.current(), "y")(previous, key);
    if (side) slideIn(ref.current, side);
  }, [key, ref]);
}

/**
 * Search results opening over a conversation, and going back to it: forward pushes in from the
 * right, back comes in from the left.
 */
export function useSlideOnSearch(ref: RefObject<HTMLElement | null>, searching: boolean) {
  const was = useRef(searching);
  useLayoutEffect(() => {
    if (was.current === searching) return;
    was.current = searching;
    if (ref.current) slideIn(ref.current, searching ? "right" : "left");
  }, [searching, ref]);
}
