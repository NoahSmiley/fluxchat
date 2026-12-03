import { useEffect, useRef, useState, type ReactNode } from "react";

export type ItemState = "entering" | "exiting" | "idle";

type Rendered<T> = T & { _exiting?: boolean };

/**
 * The next list to render: `items` in their order, with items that just left kept (as exiting)
 * right after the item they followed, so a row collapses where it was instead of jumping.
 */
function mergeExiting<T extends { key: string }>(previous: Rendered<T>[], items: T[]): { next: Rendered<T>[]; left: string[] } {
  const current = new Map(items.map((i) => [i.key, i]));
  const next: Rendered<T>[] = [];
  const emitted = new Set<string>();
  const left: string[] = [];
  let cursor = 0;

  const emitThrough = (key: string) => {
    while (cursor < items.length) {
      const item = items[cursor++];
      if (emitted.has(item.key)) continue;
      emitted.add(item.key);
      next.push({ ...item, _exiting: false });
      if (item.key === key) return;
    }
  };

  for (const prev of previous) {
    if (current.has(prev.key)) {
      if (!emitted.has(prev.key)) emitThrough(prev.key);
      continue;
    }
    if (!prev._exiting) left.push(prev.key);
    next.push({ ...prev, _exiting: true });
  }
  emitThrough("");
  return { next, left };
}

/**
 * Minimal AnimatePresence: removed items stay rendered (state "exiting") for `duration` ms so
 * they can animate out where they were, and new items render as "entering" in their place.
 */
export function AnimatedList<T extends { key: string }>({
  items,
  renderItem,
  duration = 220,
}: {
  items: T[];
  renderItem: (item: T, state: ItemState) => ReactNode;
  /** How long an item stays as "exiting" (and new ones as "entering"), in ms. */
  duration?: number;
}) {
  const renderedRef = useRef<Rendered<T>[]>(items);
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const enteringRef = useRef(new Set<string>());
  const prevKeysRef = useRef(items.map((i) => i.key).join(","));
  const mountedRef = useRef(false);
  const [, forceRender] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const keys = items.map((i) => i.key).join(",");
  if (keys !== prevKeysRef.current) {
    prevKeysRef.current = keys;

    // An item that came back before its exit finished stays.
    for (const item of items) {
      clearTimeout(timersRef.current.get(item.key));
      timersRef.current.delete(item.key);
    }

    const previousKeys = new Set(renderedRef.current.filter((r) => !r._exiting).map((r) => r.key));
    const { next, left } = mergeExiting(renderedRef.current, items);
    renderedRef.current = next;

    // Items present on mount appear without an enter animation.
    if (mountedRef.current) {
      const arrived = items.filter((i) => !previousKeys.has(i.key)).map((i) => i.key);
      for (const key of arrived) enteringRef.current.add(key);
      if (arrived.length > 0) {
        // Re-render when the entrance is over, so "entering" styles (a clip, say) come off.
        setTimeout(() => {
          for (const key of arrived) enteringRef.current.delete(key);
          forceRender((n) => n + 1);
        }, duration);
      }
    }

    for (const key of left) {
      timersRef.current.set(key, setTimeout(() => {
        timersRef.current.delete(key);
        renderedRef.current = renderedRef.current.filter((r) => r.key !== key || !r._exiting);
        forceRender((n) => n + 1);
      }, duration));
    }
  } else {
    // Same keys: refresh item data (lock state, participant counts...) in place.
    const current = new Map(items.map((i) => [i.key, i]));
    renderedRef.current = renderedRef.current.map((prev) => {
      const item = current.get(prev.key);
      return item && !prev._exiting ? { ...item, _exiting: false } : prev;
    });
  }

  return <>{renderedRef.current.map((item) => renderItem(
    item,
    item._exiting ? "exiting" : enteringRef.current.has(item.key) ? "entering" : "idle",
  ))}</>;
}
