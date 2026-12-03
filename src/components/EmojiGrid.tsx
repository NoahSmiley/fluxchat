import { memo, useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { customEmojiUrl, twemojiHtml } from "@/lib/emoji.js";
import { CELL_SIZE, GRID_COLUMNS, type PickerCell, type PickerSection } from "./emojiPickerData.js";

export function cellId(pickerId: string, key: string) {
  return `${pickerId}-${key.replace(/[^A-Za-z0-9_-]/g, (ch) => ch.codePointAt(0)!.toString(16))}`;
}

/** The emoji itself at any size: twemoji for standard, the uploaded image for custom. */
export function EmojiGlyph({ cell, className }: { cell: PickerCell; className?: string }) {
  if (cell.custom) return <img className={`custom-emoji ${className ?? ""}`} src={customEmojiUrl(cell.custom)} alt={cell.shortcode} draggable={false} />;
  return <span className={className} dangerouslySetInnerHTML={{ __html: twemojiHtml(cell.native ?? cell.value) }} />;
}

const Cell = memo(function Cell({ cell, id, active, onPick, onHover, onMenu }: {
  cell: PickerCell;
  id: string;
  active: boolean;
  onPick: (cell: PickerCell) => void;
  onHover: (cell: PickerCell) => void;
  onMenu: (e: MouseEvent, cell: PickerCell) => void;
}) {
  return (
    <button
      type="button"
      id={id}
      role="option"
      tabIndex={-1}
      className="emoji-cell"
      data-active={active || undefined}
      aria-label={cell.name}
      aria-selected={active}
      onClick={() => onPick(cell)}
      onMouseEnter={() => onHover(cell)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onMenu(e, cell);
      }}
    >
      <EmojiGlyph cell={cell} />
    </button>
  );
});

/** Renders a section's cells only once it scrolls near the viewport; ~1,900 images at once is slow. */
function useNearViewport(ref: RefObject<HTMLElement | null>, root: RefObject<HTMLElement | null>, eager: boolean) {
  const [near, setNear] = useState(eager);
  useEffect(() => {
    const el = ref.current;
    if (near || !el || typeof IntersectionObserver === "undefined") {
      if (!near && typeof IntersectionObserver === "undefined") setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) setNear(true); },
      { root: root.current, rootMargin: "240px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [near, ref, root]);
  return near;
}

export function EmojiSection({ section, pickerId, activeKey, scrollRef, eager, sectionRef, onPick, onHover, onMenu }: {
  section: PickerSection;
  pickerId: string;
  activeKey: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Render at once (the first sections, search results). */
  eager: boolean;
  sectionRef: (el: HTMLElement | null) => void;
  onPick: (cell: PickerCell) => void;
  onHover: (sectionId: string, cell: PickerCell) => void;
  onMenu: (e: MouseEvent, cell: PickerCell) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const sectionId = section.id;
  const hover = useCallback((cell: PickerCell) => onHover(sectionId, cell), [onHover, sectionId]);
  const near = useNearViewport(gridRef, scrollRef, eager);
  const rows = Math.ceil(section.cells.length / GRID_COLUMNS);

  return (
    <section ref={sectionRef} className="ep-section" role="group" data-section={section.id} aria-label={section.title}>
      <h3 className="ep-section-title">{section.title}</h3>
      {section.cells.length === 0 ? (
        section.empty && <p className="ep-empty">{section.empty}</p>
      ) : (
        <div ref={gridRef} className="ep-grid" style={near ? undefined : { height: rows * CELL_SIZE }}>
          {near && section.cells.map((cell) => (
            <Cell
              key={cell.key}
              cell={cell}
              id={cellId(pickerId, `${section.id}-${cell.key}`)}
              active={activeKey === `${section.id}-${cell.key}`}
              onPick={onPick}
              onHover={hover}
              onMenu={onMenu}
            />
          ))}
        </div>
      )}
    </section>
  );
}
