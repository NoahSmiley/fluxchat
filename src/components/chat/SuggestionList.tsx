import { useEffect, useRef, type ReactNode } from "react";

export interface Suggestion {
  key: string;
  leading?: ReactNode;
  label: ReactNode;
  /** Right-aligned, muted: a status, a shortcode, a hint. */
  hint?: ReactNode;
}

/**
 * A listbox driven from a text field that keeps focus (autocomplete, search filters): the field
 * moves `active` with the arrow keys; a press picks without taking focus from the field.
 */
export function SuggestionList({ id, label, items, active, onActive, onPick, className }: {
  id: string;
  /** The 11px section label above the rows. */
  label?: string;
  items: Suggestion[];
  active: number;
  onActive: (index: number) => void;
  onPick: (index: number) => void;
  className?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div
      ref={listRef}
      className={`suggest ${className ?? ""}`}
      // Keep focus (and the caret) in the field that drives the list.
      onMouseDown={(e) => e.preventDefault()}
    >
      {label && <div className="suggest-label" aria-hidden="true">{label}</div>}
      <div id={id} role="listbox" aria-label={label}>
        {items.map((item, i) => (
          <div
            key={item.key}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === active}
            data-index={i}
            data-active={i === active || undefined}
            className="suggest-row"
            onMouseEnter={() => onActive(i)}
            onClick={() => onPick(i)}
          >
            {item.leading && <span className="suggest-leading">{item.leading}</span>}
            <span className="suggest-text">{item.label}</span>
            {item.hint && <span className="suggest-hint">{item.hint}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
