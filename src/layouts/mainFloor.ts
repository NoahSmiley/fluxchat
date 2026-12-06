import { useLayoutEffect } from "react";

/** A view's bottom bar, among its own children: the composer, or the call's controls. */
function bottomBarOf(view: Element | null): HTMLElement | null {
  for (const child of view?.children ?? []) {
    if (child.matches(".composer")) return child as HTMLElement;
    if (child.matches(".call-controls")) return child.querySelector<HTMLElement>(".call-controls-tray");
  }
  return null;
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
    let bar: HTMLElement | null = null;
    const measure = () => {
      if (!bar) {
        root.style.removeProperty("--main-floor");
        return;
      }
      const floor = main.getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
      root.style.setProperty("--main-floor", `${Math.max(0, Math.round(floor))}px`);
    };
    const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    const views = new MutationObserver(() => find());
    const find = () => {
      views.disconnect();
      views.observe(main, { childList: true });
      if (main.firstElementChild) views.observe(main.firstElementChild, { childList: true });
      const next = bottomBarOf(main.firstElementChild);
      if (next !== bar) {
        if (bar) sizes?.unobserve(bar);
        bar = next;
        if (bar) sizes?.observe(bar);
      }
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
