import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Star, StarOff } from "lucide-react";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { favoritesCache } from "@/lib/emojiCache.js";
import { ContextMenu, Popover } from "./ui/index.js";
import { EmojiPickerTabs } from "./EmojiPickerTabs.js";
import { EmojiSearchField } from "./EmojiSearch.js";
import { EmojiGlyph, EmojiSection, cellId } from "./EmojiGrid.js";
import { buildSections, loadRecents, recordRecent, searchSections, GRID_COLUMNS, type PickerCell } from "./emojiPickerData.js";

/** Sections rendered at once on open; the rest render as they scroll near. */
/** Rows of emoji rendered as the picker opens: over twice what it shows; the rest as they scroll near. */
const EAGER_ROWS = 24;

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose: () => void;
  /** "auto" opens above the anchor, right-aligned (flipping below when there's no room); "right" opens beside it. */
  placement: "right" | "auto";
  /** The element it opens from. Without one, the element the picker is rendered inside. */
  anchor?: HTMLElement | null;
}

interface NavCell {
  sectionId: string;
  cell: PickerCell;
}

/**
 * Emoji, as a popover of about 352 by 420: search, recents, favorites, every category in one
 * scrolling grid with sticky headers and a jump bar, and a footer naming the emoji under the
 * pointer or the keyboard. Render it while open; it calls onClose on Escape or an outside press.
 */
export default function EmojiPicker({ onSelect, onClose, placement, anchor }: EmojiPickerProps) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const selfId = useAuthStore((s) => s.user?.id);
  const pickerId = useId().replace(/:/g, "");
  const gridId = `${pickerId}-grid`;

  const [marker, setMarker] = useState<HTMLSpanElement | null>(null);
  const [search, setSearch] = useState("");
  const query = useDeferredValue(search.trim());
  const [standardFavorites, setStandardFavorites] = useState(() => favoritesCache.standard ?? new Set<string>());
  const [customFavoriteIds, setCustomFavoriteIds] = useState(() => favoritesCache.customIds ?? new Set<string>());
  const [recents] = useState(loadRecents);
  const [active, setActive] = useState<{ row: number; col: number } | null>(null);
  const [visibleSection, setVisibleSection] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; cell: PickerCell; favorite: boolean } | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionEls = useRef(new Map<string, HTMLElement>());

  useEffect(() => {
    api.getEmojiFavorites()
      .then((favorites) => {
        favoritesCache.set(favorites);
        setStandardFavorites(new Set(favorites.standard));
        setCustomFavoriteIds(new Set(favorites.customIds));
      })
      .catch(() => {});
  }, []);

  const searching = query.length > 0;
  const sections = useMemo(
    () => (searching
      ? searchSections(query, customEmojis)
      : buildSections({ customEmojis, standardFavorites, customFavoriteIds, recents, selfId })),
    [searching, query, customEmojis, standardFavorites, customFavoriteIds, recents, selfId],
  );

  // Rows of cells across sections (each section starts a row), for the arrow keys.
  const rows = useMemo(() => {
    const out: NavCell[][] = [];
    for (const section of sections) {
      for (let i = 0; i < section.cells.length; i += GRID_COLUMNS) {
        out.push(section.cells.slice(i, i + GRID_COLUMNS).map((cell) => ({ sectionId: section.id, cell })));
      }
    }
    return out;
  }, [sections]);
  /** Rows of emoji above each section. */
  const rowsBefore = useMemo(() => {
    let total = 0;
    return sections.map((section) => {
      const before = total;
      total += Math.ceil(section.cells.length / GRID_COLUMNS);
      return before;
    });
  }, [sections]);
  const positions = useMemo(() => {
    const map = new Map<string, { row: number; col: number }>();
    rows.forEach((row, r) => row.forEach((nav, c) => map.set(`${nav.sectionId}-${nav.cell.key}`, { row: r, col: c })));
    return map;
  }, [rows]);

  // A new search highlights its best match, so Enter picks it.
  useEffect(() => {
    setActive(searching && rows.length > 0 ? { row: 0, col: 0 } : null);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [searching, query, rows.length]);

  const activeNav = active ? rows[active.row]?.[active.col] ?? null : null;
  const activeKey = activeNav ? `${activeNav.sectionId}-${activeNav.cell.key}` : null;
  const activeDomId = activeKey ? cellId(pickerId, activeKey) : null;

  const pick = useCallback((cell: PickerCell) => {
    recordRecent(cell.value);
    onSelect(cell.value);
  }, [onSelect]);

  // Hover highlights the cell under the pointer (the footer names it).
  const onCellHover = useCallback((sectionId: string, cell: PickerCell) => {
    const pos = positions.get(`${sectionId}-${cell.key}`);
    if (pos) setActive(pos);
  }, [positions]);

  const openMenu = useCallback((e: MouseEvent, cell: PickerCell) => {
    const favorite = cell.custom ? customFavoriteIds.has(cell.custom.id) : standardFavorites.has(cell.value);
    setMenu({ x: e.clientX, y: e.clientY, cell, favorite });
  }, [customFavoriteIds, standardFavorites]);

  async function toggleFavorite(cell: PickerCell, favorite: boolean) {
    if (cell.custom) {
      const id = cell.custom.id;
      await (favorite ? api.removeCustomFavorite(id) : api.addCustomFavorite(id));
      const next = new Set(customFavoriteIds);
      if (favorite) next.delete(id);
      else next.add(id);
      setCustomFavoriteIds(next);
      favoritesCache.set({ standard: [...standardFavorites], customIds: [...next] });
    } else {
      await (favorite ? api.removeStandardFavorite(cell.value) : api.addStandardFavorite(cell.value));
      const next = new Set(standardFavorites);
      if (favorite) next.delete(cell.value);
      else next.add(cell.value);
      setStandardFavorites(next);
      favoritesCache.set({ standard: [...next], customIds: [...customFavoriteIds] });
    }
  }

  // Keep the highlighted cell in view (scrolling its section in first if it hasn't rendered yet).
  useEffect(() => {
    if (!activeDomId || !activeNav) return;
    const el = document.getElementById(activeDomId);
    if (el) el.scrollIntoView({ block: "nearest" });
    else sectionEls.current.get(activeNav.sectionId)?.scrollIntoView({ block: "start" });
  }, [activeDomId, activeNav]);

  function jumpTo(sectionId: string) {
    const scroller = scrollRef.current;
    const section = sectionEls.current.get(sectionId);
    if (scroller && section) scroller.scrollTo({ top: section.offsetTop - scroller.offsetTop });
    setVisibleSection(sectionId);
  }

  function onScroll() {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const top = scroller.scrollTop + scroller.offsetTop + 1;
    let current: string | null = sections[0]?.id ?? null;
    for (const section of sections) {
      const el = sectionEls.current.get(section.id);
      if (el && el.offsetTop <= top) current = section.id;
    }
    setVisibleSection(current);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (rows.length === 0) return;
    const move = (row: number, col: number) => {
      e.preventDefault();
      const r = Math.max(0, Math.min(rows.length - 1, row));
      setActive({ row: r, col: Math.max(0, Math.min(rows[r].length - 1, col)) });
    };
    switch (e.key) {
      case "ArrowDown":
        if (!active) move(0, 0);
        else move(active.row + 1, active.col);
        break;
      case "ArrowUp":
        if (active && active.row === 0) {
          e.preventDefault();
          setActive(null);
        } else if (active) move(active.row - 1, active.col);
        break;
      case "ArrowRight":
        if (!active) return;
        if (active.col < rows[active.row].length - 1) move(active.row, active.col + 1);
        else if (active.row < rows.length - 1) move(active.row + 1, 0);
        else e.preventDefault();
        break;
      case "ArrowLeft":
        if (!active) return;
        if (active.col > 0) move(active.row, active.col - 1);
        else if (active.row > 0) move(active.row - 1, rows[active.row - 1].length - 1);
        else e.preventDefault();
        break;
      case "Enter":
        if (activeNav) {
          e.preventDefault();
          pick(activeNav.cell);
        }
        break;
    }
  }

  const anchorEl = anchor ?? marker?.parentElement ?? null;
  const shownSection = searching ? "results" : (visibleSection ?? sections[0]?.id ?? null);

  return (
    <>
      {!anchor && <span ref={setMarker} hidden />}
      <Popover
        open
        anchor={anchorEl}
        anchorInside
        onOpenChange={(open) => { if (!open) onClose(); }}
        side={placement === "right" ? "right" : "top"}
        align={placement === "right" ? "start" : "end"}
        offset={8}
        flush
        autoFocus="first"
        aria-label="Emoji picker"
      >
        <div className="ep">
          <EmojiSearchField
            value={search}
            onChange={setSearch}
            onKeyDown={onKeyDown}
            gridId={gridId}
            activeId={activeDomId}
          />
          {!searching && <EmojiPickerTabs sections={sections} activeId={shownSection} onJump={jumpTo} />}
          <div ref={scrollRef} id={gridId} className="ep-scroll" role="listbox" aria-label="Emoji" onScroll={onScroll}>
            {sections.map((section, i) => (
              <EmojiSection
                key={section.id}
                section={section}
                pickerId={pickerId}
                activeKey={activeKey}
                scrollRef={scrollRef}
                eagerRows={searching ? Infinity : Math.max(0, EAGER_ROWS - rowsBefore[i])}
                sectionRef={(el) => {
                  if (el) sectionEls.current.set(section.id, el);
                  else sectionEls.current.delete(section.id);
                }}
                onPick={pick}
                onHover={onCellHover}
                onMenu={openMenu}
              />
            ))}
          </div>
          <footer className="ep-footer" aria-live="polite">
            {activeNav ? (
              <>
                <EmojiGlyph cell={activeNav.cell} className="ep-footer-glyph" />
                <span className="ep-footer-name">{activeNav.cell.name}</span>
                <span className="ep-footer-code">{activeNav.cell.shortcode}</span>
              </>
            ) : (
              <span className="ep-footer-hint">Arrow keys move, Enter picks, right-click to favorite</span>
            )}
          </footer>
        </div>

        {menu && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            onClose={() => setMenu(null)}
            items={[{
              label: menu.favorite ? "Remove from favorites" : "Add to favorites",
              icon: menu.favorite ? <StarOff /> : <Star />,
              onClick: () => { toggleFavorite(menu.cell, menu.favorite).catch(() => {}); },
            }]}
          />
        )}
      </Popover>
    </>
  );
}
