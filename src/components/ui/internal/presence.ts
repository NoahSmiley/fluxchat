import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Longest an exit may hold an element on screen if its animation never reports finishing. */
const EXIT_TIMEOUT_MS = 600;

/**
 * Calls `done` once the finite CSS animations running in `el` (and its subtree) have finished;
 * at once when there are none (Minimal theme, reduced motion, or no animation support). Returns a
 * cancel function. Infinite animations (spinners, typing dots) are ignored.
 */
function waitForExit(el: Element, done: () => void): () => void {
  let cancelled = false;
  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(timer);
    done();
  };
  const animations = typeof el.getAnimations === "function"
    ? el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
    : [];
  const timer = setTimeout(finish, EXIT_TIMEOUT_MS);
  if (animations.length === 0) finish();
  else Promise.all(animations.map((a) => a.finished)).then(finish, finish);
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

/**
 * Keeps something mounted while its exit animation plays. `present` follows `open` immediately
 * when it opens; when it closes, `closing` is true until the animations inside `ref` finish, then
 * `present` turns false. Style the exit on `[data-state="closed"]`.
 */
export function usePresence<T extends Element>(open: boolean): { present: boolean; closing: boolean; ref: RefObject<T | null> } {
  const ref = useRef<T>(null);
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);

  useEffect(() => {
    if (open || !present) return;
    const el = ref.current;
    if (!el) {
      setPresent(false);
      return;
    }
    return waitForExit(el, () => setPresent(false));
  }, [open, present]);

  return { present: present || open, closing: present && !open, ref };
}

/**
 * When the element in `ref` is unmounted by its parent (not by its own exit), shows an inert clone
 * of it in the same place playing its `[data-state="closed"]` exit, then removes the clone. This
 * gives conditionally rendered menus and dialogs (`{open && <Menu/>}`) their exit motion without
 * changing the call site. Pass `skip` true when the component already played its own exit.
 */
export function useExitGhost(ref: RefObject<HTMLElement | null>, skip: boolean) {
  const skipRef = useRef(skip);
  useLayoutEffect(() => {
    skipRef.current = skip;
  });

  useLayoutEffect(() => () => {
    // Read the element now, not on mount: a portal can move to a new container after mounting
    // (when its parent layer's container appears), and the ghost must copy the live one. Layout
    // cleanups run before React detaches the node, so it is still in place here.
    const el = ref.current;
    const parent = el?.parentNode;
    if (skipRef.current || !el || !parent) return;
    // Wait for React to finish the commit: a StrictMode re-mount leaves the node in place, and a
    // parent that is unmounting too takes its own ghost (which already contains this node).
    queueMicrotask(() => {
      if (el.isConnected || !parent.isConnected) return;
      const ghost = el.cloneNode(true) as HTMLElement;
      for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>("[data-state]")]) node.dataset.state = "closed";
      ghost.setAttribute("aria-hidden", "true");
      ghost.inert = true;
      ghost.style.pointerEvents = "none";
      parent.appendChild(ghost);
      waitForExit(ghost, () => ghost.remove());
    });
  }, [ref]);
}
