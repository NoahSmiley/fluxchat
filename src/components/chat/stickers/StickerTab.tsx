import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Search } from "lucide-react";
import type { Sticker } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { stickerUrl, useStickerServerId, useStickerStore } from "@/stores/stickers.js";
import { Button, Input, Spinner } from "@/components/ui/index.js";
import { loadStickerRecents, recordStickerRecent } from "./recents.js";
import "./stickers.css";

/** Tiles per row: 4 of 80px fill the picker's 320px column. */
const COLUMNS = 4;

/**
 * The picker's Stickers tab: the server's set as a grid, the ones you sent lately first, with a
 * search by name. Every image of the set loads as the tab opens. Picking one sends it at once.
 */
export function StickerTab({ onPick }: { onPick: (sticker: Sticker) => void }) {
  const serverId = useStickerServerId();
  const set = useStickerStore((s) => (serverId ? s.sets[serverId] : undefined));
  const isAdmin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === serverId)?.role;
    return role === "owner" || role === "admin";
  });
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  /** The tile the arrow keys are on (a search starts on its first match), for Enter. */
  const [active, setActive] = useState<number | null>(null);
  const [hovered, setHovered] = useState<Sticker | null>(null);
  const [recents] = useState(loadStickerRecents);
  const gridId = useId().replace(/:/g, "");
  const gridRef = useRef<HTMLDivElement>(null);

  // Loaded as the tab opens, then kept current by the server's stickers_changed.
  const load = useCallback(() => {
    if (!serverId) return;
    setFailed(false);
    useStickerStore.getState().load(serverId).catch(() => setFailed(true));
  }, [serverId]);
  useEffect(load, [load]);

  const query = search.trim().toLowerCase();
  const shown = useMemo(() => {
    if (!set) return [];
    const rank = new Map(recents.map((id, i) => [id, i]));
    return set
      .filter((s) => !query || s.name.toLowerCase().includes(query))
      .map((sticker, order) => ({ sticker, order }))
      .sort((a, b) => (rank.get(a.sticker.id) ?? Infinity) - (rank.get(b.sticker.id) ?? Infinity) || a.order - b.order)
      .map(({ sticker }) => sticker);
  }, [set, recents, query]);

  useEffect(() => setActive(query ? 0 : null), [query]);
  const current = hovered ?? (active === null ? null : shown[active]) ?? null;

  function pick(sticker: Sticker) {
    recordStickerRecent(sticker.id);
    onPick(sticker);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (shown.length === 0) return;
    const move = (by: number) => {
      e.preventDefault();
      const next = active === null ? 0 : Math.max(0, Math.min(shown.length - 1, active + by));
      setActive(next);
      setHovered(null);
      gridRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
    };
    if (e.key === "ArrowRight") move(1);
    else if (e.key === "ArrowLeft") move(-1);
    else if (e.key === "ArrowDown") move(COLUMNS);
    else if (e.key === "ArrowUp") move(-COLUMNS);
    else if (e.key === "Enter" && active !== null && shown[active]) {
      e.preventDefault();
      pick(shown[active]);
    }
  }

  let body;
  if (!set && failed) {
    body = (
      <div className="xp-state">
        <span>Couldn't load stickers.</span>
        <Button size="sm" variant="secondary" onClick={load}>Retry</Button>
      </div>
    );
  } else if (!set) {
    body = <div className="xp-state"><Spinner size={16} label="Loading stickers" /></div>;
  } else if (set.length === 0) {
    body = <p className="ep-empty xp-empty">{isAdmin ? "No stickers yet. Add them in Settings, Stickers." : "No stickers yet."}</p>;
  } else if (shown.length === 0) {
    body = <p className="ep-empty xp-empty">No stickers match</p>;
  } else {
    body = (
      <div ref={gridRef} className="xp-sticker-grid" onMouseLeave={() => setHovered(null)}>
        {shown.map((sticker, i) => (
          <button
            key={sticker.id}
            type="button"
            id={`${gridId}-${i}`}
            role="option"
            tabIndex={-1}
            className="xp-sticker"
            aria-label={sticker.name}
            aria-selected={i === active}
            data-active={(hovered ? hovered.id === sticker.id : i === active) || undefined}
            onClick={() => pick(sticker)}
            onMouseEnter={() => setHovered(sticker)}
          >
            <img src={stickerUrl(sticker)} alt="" width={sticker.width} height={sticker.height} draggable={false} />
          </button>
        ))}
      </div>
    );
  }

  return (
    <>
      <div className="ep-search">
        <Input
          size="sm"
          icon={<Search />}
          placeholder="Search stickers"
          aria-label="Search stickers"
          role="combobox"
          aria-expanded
          aria-controls={gridId}
          aria-activedescendant={active !== null && shown[active] ? `${gridId}-${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <div id={gridId} className="ep-scroll xp-sticker-scroll" role="listbox" aria-label="Stickers">
        {body}
      </div>
      <footer className="ep-footer" aria-live="polite">
        {current ? (
          <>
            <img className="ep-footer-glyph xp-footer-sticker" src={stickerUrl(current)} alt="" draggable={false} />
            <span className="ep-footer-name">{current.name}</span>
          </>
        ) : (
          <span className="ep-footer-hint">Picking one sends it</span>
        )}
      </footer>
    </>
  );
}
