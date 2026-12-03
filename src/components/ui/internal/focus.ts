import type { Ref, RefCallback } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[contenteditable=true]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Keyboard-reachable elements inside `root`, in tab order of appearance. */
export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !el.closest("[inert],[aria-hidden=true]") && (el.getClientRects().length > 0 || isTestEnvironment()),
  );
}

/** jsdom has no layout, so every element looks invisible there. */
const isTestEnvironment = () => typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom");

/** Moves focus without scrolling the page under a floating layer. */
export function focusWithoutScroll(el: HTMLElement | null | undefined) {
  el?.focus({ preventScroll: true });
}

/** One ref callback that feeds several refs (a forwarded ref and our own). */
export function mergeRefs<T>(...refs: (Ref<T> | undefined)[]): RefCallback<T> {
  return (value) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(value);
      else if (ref) ref.current = value;
    }
  };
}
