import { cloneElement, useMemo, useRef, useState, type ReactElement, type Ref, type RefCallback } from "react";
import { usePresence } from "./internal/presence.js";
import "./Motion.css";

type Child = ReactElement<{ ref?: Ref<HTMLElement>; "data-state"?: string; "data-arrived"?: string; inert?: boolean }>;

/**
 * Both refs on one element, keeping a callback ref's cleanup (React 19): a child's ref that
 * installs something (a glide) and returns its removal is attached once and removed once.
 */
function bothRefs(a: Ref<HTMLElement> | undefined, b: Ref<HTMLElement>): RefCallback<HTMLElement> {
  return (el) => {
    const undo = [a, b].map((r) => {
      if (typeof r === "function") return r(el);
      if (r) r.current = el;
      return undefined;
    });
    return () => {
      [a, b].forEach((r, i) => {
        const cleanup = undo[i];
        if (typeof cleanup === "function") cleanup();
        else if (typeof r === "function") r(null);
        else if (r) r.current = null;
      });
    };
  };
}

/**
 * One element that comes and goes, moving as it does (docs/MOTION.md): `{x && <El/>}` becomes
 * `<Appear show={!!x}>{x && <El/>}</Appear>`. The child must be a DOM element, or a component that
 * puts `ref` and `data-*` on its root.
 * - Arriving: `data-arrived` is set when it shows after Appear mounted. What is there from the
 *   start lands as it is (a channel that opens with a reply already drafted), unless `initial`.
 * - Leaving: it stays mounted with `data-state="closed"`, out of reach (inert), until the
 *   animations in it finish, showing what it showed last; then it unmounts.
 * Its stylesheet says how: `[data-arrived] { animation: ui-in ... }` and
 * `[data-state="closed"] { animation: ui-out ... forwards }` (Motion.css has ui-rise, ui-drop and
 * ui-pop ready). With no exit animation (reduced motion, or none written) it goes at once.
 */
export function Appear({ show, initial = false, children }: { show: boolean; initial?: boolean; children: Child | null | undefined | false }) {
  const { present, closing, ref } = usePresence<HTMLElement>(show);
  // Hidden at some point while mounted: from then on, showing is an arrival.
  const [wasHidden, setWasHidden] = useState(!show);
  if (!show && !wasHidden) setWasHidden(true);
  const last = useRef(children || null);
  if (show && children) last.current = children;
  const child = present ? (show && children) || last.current : null;
  const childRef = child?.props.ref;
  const merged = useMemo(() => bothRefs(childRef, ref), [childRef, ref]);
  if (!child) return null;
  return cloneElement(child, {
    ref: merged,
    "data-state": closing ? "closed" : "open",
    "data-arrived": initial || wasHidden ? "" : undefined,
    inert: closing || undefined,
  });
}
