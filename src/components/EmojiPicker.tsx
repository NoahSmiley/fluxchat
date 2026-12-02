import { useState, useEffect, useLayoutEffect, useRef, useMemo, useDeferredValue, useCallback } from "react";
import type { CustomEmoji } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import * as api from "@/lib/api/index.js";
import { emojiData } from "@/lib/emoji.js";
import { favoritesCache } from "@/lib/emojiCache.js";
import { ContextMenu } from "./ContextMenu.js";
import { EmojiPickerTabs } from "./EmojiPickerTabs.js";
import { EmojiSearchInput, EmojiSearchResults, type EmojiSearchMatches } from "./EmojiSearch.js";
import { EmojiGrid, type EmojiMenuTarget, type UploaderGroup } from "./EmojiGrid.js";

const PANEL_WIDTH = 320;
const PANEL_HEIGHT = 420;
const GAP = 6;
const VIEWPORT_MARGIN = 8;
const MIN_SEARCH_LENGTH = 2;
const COLLAPSED_KEY = "emoji-picker-collapsed";

interface EmojiPickerProps {
  /** Ignored: the picker always shows the active server's emoji. Kept until the soundboard forms stop passing it. */
  serverId?: string;
  onSelect: (emoji: string) => void;
  onClose: () => void;
  /**
   * The panel is fixed-positioned against its parent so it escapes overflow:hidden ancestors.
   * "right" opens beside the trigger; "auto" opens above it, or below when there's more room.
   */
  placement: "right" | "auto";
}

function computePanelPosition(trigger: DOMRect, placement: EmojiPickerProps["placement"]) {
  const maxLeft = window.innerWidth - PANEL_WIDTH - VIEWPORT_MARGIN;
  const maxTop = window.innerHeight - PANEL_HEIGHT - VIEWPORT_MARGIN;

  if (placement === "right") {
    const left = trigger.right + GAP > maxLeft ? trigger.left - PANEL_WIDTH - GAP : trigger.right + GAP;
    return { left: Math.max(VIEWPORT_MARGIN, left), top: Math.max(VIEWPORT_MARGIN, Math.min(trigger.top, maxTop)) };
  }

  const spaceAbove = trigger.top - GAP;
  const spaceBelow = window.innerHeight - trigger.bottom - GAP;
  const top = spaceAbove >= PANEL_HEIGHT || spaceAbove >= spaceBelow ? trigger.top - PANEL_HEIGHT - GAP : trigger.bottom + GAP;
  return {
    left: Math.min(Math.max(VIEWPORT_MARGIN, trigger.right - PANEL_WIDTH), maxLeft),
    top: Math.max(VIEWPORT_MARGIN, Math.min(top, maxTop)),
  };
}

function loadCollapsed(): Set<string> {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY);
    if (stored !== null) return new Set(JSON.parse(stored));
  } catch {
    // Corrupt value: fall back to everything collapsed.
  }
  return new Set(emojiData.categories.map((cat) => cat.id));
}

/** Custom emoji grouped by uploader, with the current user's group first. */
function groupByUploader(customEmojis: CustomEmoji[], selfId: string | undefined) {
  const groups = new Map<string, UploaderGroup>();
  for (const emoji of customEmojis) {
    const group = groups.get(emoji.uploaderId);
    if (group) group.emojis.push(emoji);
    else groups.set(emoji.uploaderId, {
      uploaderId: emoji.uploaderId,
      uploaderUsername: emoji.uploaderUsername,
      uploaderImage: emoji.uploaderImage,
      emojis: [emoji],
    });
  }
  const list = [...groups.values()];
  const mine = list.findIndex((g) => g.uploaderId === selfId);
  if (mine > 0) list.unshift(...list.splice(mine, 1));
  return list;
}

export default function EmojiPicker({ onSelect, onClose, placement }: EmojiPickerProps) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const selfId = useAuthStore((s) => s.user?.id);

  const [search, setSearch] = useState("");
  const query = useDeferredValue(search);
  const [standardFavorites, setStandardFavorites] = useState(() => favoritesCache.standard ?? new Set<string>());
  const [customFavoriteIds, setCustomFavoriteIds] = useState(() => favoritesCache.customIds ?? new Set<string>());
  const [menu, setMenu] = useState<{ x: number; y: number; target: EmojiMenuTarget; isFavorite: boolean } | null>(null);
  const [activeSection, setActiveSection] = useState(0);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<(HTMLDivElement | null)[]>([]);

  useLayoutEffect(() => {
    const trigger = panelRef.current?.parentElement;
    if (trigger) setPosition(computePanelPosition(trigger.getBoundingClientRect(), placement));
  }, [placement]);

  useEffect(() => {
    api.getEmojiFavorites()
      .then((favorites) => {
        favoritesCache.set(favorites);
        setStandardFavorites(new Set(favorites.standard));
        setCustomFavoriteIds(new Set(favorites.customIds));
      })
      .catch(() => {});
    searchRef.current?.focus();
  }, []);

  // Close on outside click or Escape. The click listener is attached on the next tick
  // so the click that opened the picker doesn't immediately close it.
  useEffect(() => {
    const onDocumentClick = () => onClose();
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const timer = setTimeout(() => document.addEventListener("click", onDocumentClick), 0);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const toggleSection = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      return next;
    });
  }, []);

  const selectSection = useCallback((index: number) => {
    sectionRefs.current[index]?.scrollIntoView({ block: "start", behavior: "smooth" });
    setActiveSection(index);
  }, []);

  const uploaderGroups = useMemo(() => groupByUploader(customEmojis, selfId), [customEmojis, selfId]);

  const matches = useMemo((): EmojiSearchMatches | null => {
    if (query.trim().length < MIN_SEARCH_LENGTH) return null;
    const q = query.toLowerCase();
    return {
      custom: customEmojis.filter((e) => e.name.toLowerCase().includes(q)),
      standard: Object.entries(emojiData.emojis)
        .filter(([id]) => id.toLowerCase().includes(q))
        .map(([, entry]) => entry.skins[0].native),
    };
  }, [query, customEmojis]);

  const openMenu = useCallback((e: React.MouseEvent, target: EmojiMenuTarget, isFavorite: boolean) => {
    setMenu({ x: e.clientX, y: e.clientY, target, isFavorite });
  }, []);

  async function toggleFavorite({ target, isFavorite }: NonNullable<typeof menu>) {
    if (target.kind === "standard") {
      await (isFavorite ? api.removeStandardFavorite(target.native) : api.addStandardFavorite(target.native));
      const next = new Set(standardFavorites);
      if (isFavorite) next.delete(target.native);
      else next.add(target.native);
      setStandardFavorites(next);
      favoritesCache.set({ standard: [...next], customIds: [...customFavoriteIds] });
    } else {
      await (isFavorite ? api.removeCustomFavorite(target.emoji.id) : api.addCustomFavorite(target.emoji.id));
      const next = new Set(customFavoriteIds);
      if (isFavorite) next.delete(target.emoji.id);
      else next.add(target.emoji.id);
      setCustomFavoriteIds(next);
      favoritesCache.set({ standard: [...standardFavorites], customIds: [...next] });
    }
    setMenu(null);
  }

  const searching = search.trim().length >= MIN_SEARCH_LENGTH;

  return (
    <>
      <div
        className="emoji-picker-panel"
        ref={panelRef}
        style={{ position: "fixed", bottom: "auto", right: "auto", ...(position ?? { left: -9999, top: -9999, opacity: 0 }) }}
        onClick={(e) => e.stopPropagation()}
      >
        <EmojiSearchInput search={search} onSearchChange={setSearch} searchRef={searchRef} />
        {!searching && (
          <EmojiPickerTabs
            activeIndex={activeSection}
            uploaderGroups={uploaderGroups}
            navRef={navRef}
            onSelectSection={selectSection}
          />
        )}
        <div className="emoji-picker-scroll" ref={scrollRef}>
          {searching ? (
            <EmojiSearchResults
              pending={search !== query}
              matches={matches}
              query={query}
              standardFavorites={standardFavorites}
              customFavoriteIds={customFavoriteIds}
              onSelect={onSelect}
              onEmojiContextMenu={openMenu}
            />
          ) : (
            <EmojiGrid
              uploaderGroups={uploaderGroups}
              customEmojis={customEmojis}
              standardFavorites={standardFavorites}
              customFavoriteIds={customFavoriteIds}
              collapsed={collapsed}
              scrollRef={scrollRef}
              sectionRefs={sectionRefs}
              onSelect={onSelect}
              onToggleSection={toggleSection}
              onEmojiContextMenu={openMenu}
            />
          )}
        </div>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[{
            label: menu.isFavorite ? "Remove from favorites" : "Add to favorites",
            onClick: () => toggleFavorite(menu),
          }]}
        />
      )}
    </>
  );
}
