import type { KeyboardEvent } from "react";
import { Search } from "lucide-react";
import { Input } from "./ui/index.js";

/**
 * The picker's search field. Focus stays here while the arrow keys move through the grid
 * (aria-activedescendant names the highlighted emoji).
 */
export function EmojiSearchField({ value, onChange, onKeyDown, gridId, activeId }: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  gridId: string;
  activeId: string | null;
}) {
  return (
    <div className="ep-search">
      <Input
        size="sm"
        icon={<Search />}
        placeholder="Search emoji"
        aria-label="Search emoji"
        role="combobox"
        aria-expanded
        aria-controls={gridId}
        aria-activedescendant={activeId ?? undefined}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
