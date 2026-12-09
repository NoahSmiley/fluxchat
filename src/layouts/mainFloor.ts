import { useLayoutEffect } from "react";
import { liftOf } from "@/lib/glide.js";

/** Where `el` sits on screen without the motions on it and its ancestors up to `stop`. */
function restingTop(el: HTMLElement, stop: HTMLElement): number {
  let top = el.getBoundingClientRect().top;
  for (let n: HTMLElement | null = el; n && n !== stop; n = n.parentElement) top -= liftOf(n);
  return top;
}

/** A view's bottom bar, among its own children: the composer, or the call's controls. */
function bottomBarOf(view: Element | null): HTMLElement | null {
  for (const child of view?.children ?? []) {
    if (child.matches(".composer")) return child as HTMLElement;
    if (child.matches(".call-controls")) return child.querySelector<HTMLElement>(".call-controls-tray");
  }
  return null;
}

/** The view's bottom bars: its own, or each of its columns' (a channel with a thread beside it). */
function bottomBarsOf(view: Element | null): HTMLElement[] {
  const own = bottomBarOf(view);
  if (own || !view) return own ? [own] : [];
  return [...view.children].map(bottomBarOf).filter((bar): bar is HTMLElement => bar !== null);
}

/**
 * Keeps `--main-floor` on the document: how far the open view's bottom bar reaches up from the
 * main view's bottom edge (unset without one). Toasts (layout-toasts.css) and the floating stream
 * (screen-share-viewer.css) stay above it, so they never cover Send or Disconnect. It follows the
 * views as they change, the bar as it grows (a long draft) and the window, watching only the
 * view's own children, never the messages inside them.
 */
export function useMainFloor(main: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!main) return;
    const root = document.documentElement;
    let bars: HTMLElement[] = [];
    const measure = () => {
      if (bars.length === 0) {
        root.style.removeProperty("--main-floor");
        return;
      }
      // The tallest, so nothing covers any of them; where each rests, not where a motion has it
      // (the call's controls rising into place as the call opens).
      const floor = Math.max(...bars.map((bar) => main.getBoundingClientRect().bottom - restingTop(bar, main)));
      root.style.setProperty("--main-floor", `${Math.max(0, Math.round(floor))}px`);
    };
    const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    const views = new MutationObserver(() => find());
    const find = () => {
      views.disconnect();
      views.observe(main, { childList: true });
      const view = main.firstElementChild;
      if (view) {
        views.observe(view, { childList: true });
        // A channel with a thread beside it: each column's bar comes and goes in it.
        if (!bottomBarOf(view)) for (const column of view.children) views.observe(column, { childList: true });
      }
      const next = bottomBarsOf(view);
      for (const bar of bars) if (!next.includes(bar)) sizes?.unobserve(bar);
      for (const bar of next) if (!bars.includes(bar)) sizes?.observe(bar);
      bars = next;
      measure();
    };
    sizes?.observe(main);
    find();
    return () => {
      views.disconnect();
      sizes?.disconnect();
      root.style.removeProperty("--main-floor");
    };
  }, [main]);
}
