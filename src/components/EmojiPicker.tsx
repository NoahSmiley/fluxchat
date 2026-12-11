import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Apple, Car, Clock, Flag, Heart, Leaf, Lightbulb, Search, Smile, Star, StarOff, Volleyball, type LucideIcon } from "lucide-react";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { prefetchEmojiFavorites, useEmojiFavorites } from "@/lib/emojiCache.js";
import { Avatar, ContextMenu, Input, Popover, SlideSwap, Tooltip, sideInOrder } from "./ui/index.js";

/** The picker's tabs, left to right (PickerTabs). */
const PICKER_TABS = ["emoji", "stickers", "gifs"];
import { EmojiGlyph, EmojiSection, cellId } from "./EmojiGrid.js";
import { buildSections, loadRecents, recordRecent, searchSections, GRID_COLUMNS, type PickerCell } from "./emojiPickerData.js";
import { PickerTabs, type PickerExtras, type PickerTab } from "./picker/PickerTabs.js";
import { StickerTab } from "./chat/stickers/StickerTab.js";
import { GifTab } from "./chat/gifs/GifTab.js";

/** Rows of emoji rendered as the picker opens: over twice what it shows; the rest as they scroll near. */
const EAGER_ROWS = 24;

/** The jump bar's icons; custom emoji sections show their uploader. */
const CATEGORY_ICONS: Record<string, LucideIcon> = {
  recent: Clock, favorites: Star, people: Smile, nature: Leaf, foods: Apple, activity: Volleyball,
  places: Car, objects: Lightbulb, symbols: Heart, flags: Flag,
};

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose: () => void;
  /** "auto" opens above the anchor, right-aligned (flipping below when there's no room); "right" opens beside it. */
  placement: "right" | "auto";
  /** The element it opens from. Without one, the element the picker is rendered inside. */
  anchor?: HTMLElement | null;
  /** The composer's picker: tabs for the server's stickers and GIFs beside emoji. */
  extras?: PickerExtras;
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
export default function EmojiPicker({ onSelect, onClose, placement, anchor, extras }: EmojiPickerProps) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const selfId = useAuthStore((s) => s.user?.id);
  const { standard: standardFavorites, customIds: customFavoriteIds } = useEmojiFavorites();
  const pickerId = useId().replace(/:/g, "");
  const gridId = `${pickerId}-grid`;

  const [marker, setMarker] = useState<HTMLSpanElement | null>(null);
  const [search, setSearch] = useState("");
  const query = useDeferredValue(search.trim());
  const [recents] = useState(loadRecents);
  const [active, setActive] = useState<{ row: number; col: number } | null>(null);
  const [visibleSection, setVisibleSection] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; cell: PickerCell; favorite: boolean } | null>(null);
  const [tab, setTab] = useState<PickerTab>(extras?.tab ?? "emoji");

  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionEls = useRef(new Map<string, HTMLElement>());

  useEffect(() => prefetchEmojiFavorites(), []);

  const searching = query.length > 0;
  const sections = useMemo(
    () => (searching
      ? searchSections(query, customEmojis)
      : buildSections({ customEmojis, standardFavorites, customFavoriteIds, recents, selfId })),
    [searching, query, customEmojis, standardFavorites, customFavoriteIds, recents, selfId],
  );

  // Rows of cells across sections (each section starts a row) for the arrow keys, the rows above
  // each section, and each cell's place.
  const { rows, rowsBefore, positions } = useMemo(() => {
    const rows: NavCell[][] = [];
    const rowsBefore: number[] = [];
    const positions = new Map<string, { row: number; col: number }>();
    for (const section of sections) {
      rowsBefore.push(rows.length);
      for (let i = 0; i < section.cells.length; i += GRID_COLUMNS) {
        rows.push(section.cells.slice(i, i + GRID_COLUMNS).map((cell, col) => {
          positions.set(`${section.id}-${cell.key}`, { row: rows.length, col });
          return { sectionId: section.id, cell };
        }));
      }
    }
    return { rows, rowsBefore, positions };
  }, [sections]);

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
    const key = cell.custom?.id ?? cell.value;
    if (cell.custom) await (favorite ? api.removeCustomFavorite(key) : api.addCustomFavorite(key));
    else await (favorite ? api.removeStandardFavorite(key) : api.addStandardFavorite(key));
    const next = new Set(cell.custom ? useEmojiFavorites.getState().customIds : useEmojiFavorites.getState().standard);
    if (favorite) next.delete(key);
    else next.add(key);
    useEmojiFavorites.setState(cell.custom ? { customIds: next } : { standard: next });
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
  const shownSection = visibleSection ?? sections[0]?.id ?? null;
  const noMatch = searching && rows.length === 0;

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
        // With tabs, each tab's search field takes focus as it opens.
        autoFocus={extras ? "none" : "first"}
        aria-label={extras ? "Emoji, stickers and GIFs" : "Emoji picker"}
      >
        <div className="ep" data-tabs={extras ? "" : undefined}>
          {extras && <PickerTabs value={tab} onChange={setTab} gifs={!!extras.onGif} />}
          {/* Another tab slides in from its side (one to the right comes in from the right). */}
          <SlideSwap swapKey={tab} from={sideInOrder(PICKER_TABS, "x")} className="ep-tab">
          {extras && tab === "stickers" ? <StickerTab onPick={extras.onSticker} />
            : extras?.onGif && tab === "gifs" ? <GifTab onPick={extras.onGif} /> : (<>
          {/* Focus stays here while the arrow keys move through the grid (aria-activedescendant names the highlighted emoji). */}
          <div className="ep-search">
            <Input
              size="sm"
              icon={<Search />}
              placeholder="Search emoji"
              aria-label="Search emoji"
              role="combobox"
              aria-expanded
              aria-controls={gridId}
              aria-activedescendant={activeDomId ?? undefined}
              autoComplete="off"
              spellCheck={false}
              autoFocus={!!extras}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
          {!searching && (
            <nav className="ep-jump" aria-label="Emoji categories">
              {sections.map((section) => {
                const Icon = CATEGORY_ICONS[section.id] ?? Smile;
                return (
                  <Tooltip key={section.id} content={section.title} side="bottom" describe={false}>
                    <button
                      type="button"
                      className="ep-jump-btn"
                      tabIndex={-1}
                      aria-label={section.title}
                      aria-current={shownSection === section.id || undefined}
                      onClick={() => jumpTo(section.id)}
                    >
                      {section.uploader ? <Avatar name={section.uploader.name} src={section.uploader.image} size={16} decorative /> : <Icon />}
                    </button>
                  </Tooltip>
                );
              })}
            </nav>
          )}
          <div ref={scrollRef} id={gridId} className="ep-scroll" role="listbox" aria-label="Emoji" onScroll={onScroll}>
            {noMatch ? <p className="ep-empty ep-no-match">No emoji match</p> : sections.map((section, i) => (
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
              <span className="ep-footer-hint">Arrow keys move, Enter picks</span>
            )}
          </footer>
          </>)}
          </SlideSwap>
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
