import { useCallback, useState } from "react";

/** A set of ids (e.g. collapsed sections) with a toggle that also persists it. */
export function useToggleSet(load: () => Set<string>, save: (ids: Set<string>) => void) {
  const [ids, setIds] = useState(load);
  const toggle = useCallback((id: string) => {
    setIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      save(next);
      return next;
    });
  }, [save]);
  return [ids, toggle] as const;
}
