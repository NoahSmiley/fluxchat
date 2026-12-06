import { useLayoutEffect, type RefObject } from "react";

/** How much may be left past the end before it counts as more: rounding, not content. */
const SLACK_PX = 1;

/** Whether some of a scrolling element lies past its end: below it, or to its right along `x`. */
function hasMore(el: HTMLElement, axis: "x" | "y"): boolean {
  const rest = axis === "y"
    ? el.scrollHeight - el.clientHeight - el.scrollTop
    : el.scrollWidth - el.clientWidth - el.scrollLeft;
  return rest > SLACK_PX;
}

/**
 * Marks a scrolling list with `data-more` while some of it lies past its end, so its CSS can
 * fade that edge as a hint that there is more to see. It follows scrolling, the list's own size,
 * and its content coming, going and resizing.
 */
export function useScrollMore(ref: RefObject<HTMLElement | null>, axis: "x" | "y" = "y") {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => el.toggleAttribute("data-more", hasMore(el, axis));
    update();
    el.addEventListener("scroll", update, { passive: true });

    const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    const observeAll = () => {
      if (!sizes) return;
      sizes.disconnect();
      sizes.observe(el);
      for (const child of el.children) sizes.observe(child);
    };
    observeAll();
    const children = new MutationObserver(() => {
      observeAll();
      update();
    });
    children.observe(el, { childList: true });

    return () => {
      el.removeEventListener("scroll", update);
      sizes?.disconnect();
      children.disconnect();
      el.removeAttribute("data-more");
    };
  }, [ref, axis]);
}
