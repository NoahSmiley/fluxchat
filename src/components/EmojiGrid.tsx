import { memo, useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { customEmojiUrl, emojiImageUrl } from "@/lib/emoji.js";
import { spriteOf, spriteStyle } from "@/lib/emojiSprite.js";
import { CELL_SIZE, GRID_COLUMNS, type PickerCell, type PickerSection } from "./emojiPickerData.js";

export function cellId(pickerId: string, key: string) {
  return `${pickerId}-${key.replace(/[^A-Za-z0-9_-]/g, (ch) => ch.codePointAt(0)!.toString(16))}`;
}

/** The emoji itself at any size: its bundled Twemoji image for standard, the uploaded image for custom. */
export function EmojiGlyph({ cell, className }: { cell: PickerCell; className?: string }) {
  const [kind, src] = cell.custom ? ["custom-emoji", customEmojiUrl(cell.custom)] : ["emoji", emojiImageUrl(cell.icon!)];
  return <img className={className ? `${kind} ${className}` : kind} src={src} alt={cell.custom ? cell.shortcode : cell.value} draggable={false} />;
}

/**
 * The emoji in a list of many, `size` px square: a standard one from its category's sprite sheet
 * (lib/emojiSprite.ts), one decoded picture for the whole category, where an image of each would
 * be a document of its own to load, lay out and paint; a custom one as its uploaded image. What it
 * shows is named by the row it sits in, so the picture itself is hidden from screen readers.
 */
export function EmojiSprite({ cell, size, className }: { cell: PickerCell; size: number; className?: string }) {
  const place = cell.custom ? null : spriteOf(cell.icon!);
  if (!place) return <EmojiGlyph cell={cell} className={className} />;
  return <span className={className ? `emoji-sprite ${className}` : "emoji-sprite"} style={spriteStyle(place, size)} aria-hidden="true" />;
}

/** An emoji's size in its 32 px cell (emoji-grid.css). */
const EMOJI_SIZE = 22;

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
      <EmojiSprite cell={cell} size={EMOJI_SIZE} />
    </button>
  );
});

/** Renders cells only once they scroll near the viewport; ~1,900 images at once is slow. */
function useNearViewport(ref: RefObject<HTMLElement | null>, root: RefObject<HTMLElement | null>, eager: boolean) {
  const [near, setNear] = useState(eager);
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) setNear(true); },
      { root: root.current, rootMargin: "240px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [near, ref, root]);
  return near;
}

/** A section's cells are rendered in blocks of this many rows, each when it comes near the viewport. */
const CHUNK_ROWS = 6;

/** One block of a section's grid: placeholder rows until it scrolls near, then its cells. */
function GridChunk({ cells, sectionId, pickerId, activeKey, scrollRef, eager, onPick, onHover, onMenu }: {
  cells: PickerCell[];
  sectionId: string;
  pickerId: string;
  activeKey: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  eager: boolean;
  onPick: (cell: PickerCell) => void;
  onHover: (cell: PickerCell) => void;
  onMenu: (e: MouseEvent, cell: PickerCell) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const near = useNearViewport(gridRef, scrollRef, eager);
  const rows = Math.ceil(cells.length / GRID_COLUMNS);
  return (
    <div ref={gridRef} className="ep-grid" style={near ? undefined : { height: rows * CELL_SIZE }}>
      {near && cells.map((cell) => (
        <Cell
          key={cell.key}
          cell={cell}
          id={cellId(pickerId, `${sectionId}-${cell.key}`)}
          active={activeKey === `${sectionId}-${cell.key}`}
          onPick={onPick}
          onHover={onHover}
          onMenu={onMenu}
        />
      ))}
    </div>
  );
}

export function EmojiSection({ section, pickerId, activeKey, scrollRef, eagerRows, sectionRef, onPick, onHover, onMenu }: {
  section: PickerSection;
  pickerId: string;
  activeKey: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** How many of its first rows render at once (what the picker shows as it opens; all for search results). */
  eagerRows: number;
  sectionRef: (el: HTMLElement | null) => void;
  onPick: (cell: PickerCell) => void;
  onHover: (sectionId: string, cell: PickerCell) => void;
  onMenu: (e: MouseEvent, cell: PickerCell) => void;
}) {
  const sectionId = section.id;
  const hover = useCallback((cell: PickerCell) => onHover(sectionId, cell), [onHover, sectionId]);
  // Blocks stack with no gap, so the grid reads as one.
  const chunk = CHUNK_ROWS * GRID_COLUMNS;
  const chunks: PickerCell[][] = [];
  for (let i = 0; i < section.cells.length; i += chunk) chunks.push(section.cells.slice(i, i + chunk));

  return (
    <section ref={sectionRef} className="ep-section" role="group" data-section={section.id} aria-label={section.title}>
      <h3 className="ep-section-title">{section.title}</h3>
      {section.cells.length === 0 ? (
        section.empty && <p className="ep-empty">{section.empty}</p>
      ) : chunks.map((cells, i) => (
        <GridChunk
          key={i}
          cells={cells}
          sectionId={sectionId}
          pickerId={pickerId}
          activeKey={activeKey}
          scrollRef={scrollRef}
          eager={i * CHUNK_ROWS < eagerRows}
          onPick={onPick}
          onHover={hover}
          onMenu={onMenu}
        />
      ))}
    </section>
  );
}
