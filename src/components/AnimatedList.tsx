import { useEffect, useRef, useState, type ReactNode } from "react";

type ItemState = "entering" | "exiting" | "idle";

/**
 * Minimal AnimatePresence: removed items stay rendered (state "exiting") for
 * `duration` ms so they can animate out, and new items render as "entering".
 */
export function AnimatedList<T extends { key: string }>({
  items,
  renderItem,
  duration = 500,
}: {
  items: T[];
  renderItem: (item: T, state: ItemState) => ReactNode;
  duration?: number;
}) {
  const renderedRef = useRef<(T & { _exiting?: boolean })[]>(items);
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
  const current = new Map(items.map((i) => [i.key, i]));
  if (keys !== prevKeysRef.current) {
    prevKeysRef.current = keys;

    // An item that came back before its exit finished stays.
    for (const key of current.keys()) {
      clearTimeout(timersRef.current.get(key));
      timersRef.current.delete(key);
    }

    // Keep existing items in place (removed ones as exiting) and append new ones.
    const previousKeys = new Set(renderedRef.current.map((r) => r.key));
    const newlyExiting: string[] = [];
    const next: (T & { _exiting?: boolean })[] = renderedRef.current.map((prev) => {
      const item = current.get(prev.key);
      if (item) return { ...item, _exiting: false };
      if (!prev._exiting) newlyExiting.push(prev.key);
      return { ...prev, _exiting: true };
    });
    for (const item of items) {
      if (previousKeys.has(item.key)) continue;
      // Items present on mount appear without an enter animation.
      if (mountedRef.current) enteringRef.current.add(item.key);
      next.push({ ...item, _exiting: false });
    }
    renderedRef.current = next;

    if (enteringRef.current.size > 0) setTimeout(() => enteringRef.current.clear(), duration);

    for (const key of newlyExiting) {
      timersRef.current.set(key, setTimeout(() => {
        timersRef.current.delete(key);
        renderedRef.current = renderedRef.current.filter((r) => r.key !== key);
        forceRender((n) => n + 1);
      }, duration));
    }
  } else {
    // Same keys: refresh item data (lock state, participant counts...) in place.
    renderedRef.current = renderedRef.current.map((prev) => {
      const item = current.get(prev.key);
      return item ? { ...item, _exiting: prev._exiting } : prev;
    });
  }

  return <>{renderedRef.current.map((item) => renderItem(
    item,
    item._exiting ? "exiting" : enteringRef.current.has(item.key) ? "entering" : "idle",
  ))}</>;
}
