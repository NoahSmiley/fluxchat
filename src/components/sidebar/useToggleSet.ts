import { useCallback, useState } from "react";

/** A set of ids (e.g. collapsed sections) kept in localStorage under `key`, with a toggle. */
export function useToggleSet(key: string) {
  const [ids, setIds] = useState(() => {
    try {
      return new Set<string>(JSON.parse(localStorage.getItem(key) ?? "[]"));
    } catch {
      return new Set<string>();
    }
  });
  const toggle = useCallback((id: string) => setIds((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    localStorage.setItem(key, JSON.stringify([...next]));
    return next;
  }), [key]);
  return [ids, toggle] as const;
}
