import type { RefObject } from "react";
import type { CustomEmoji } from "@/types/shared.js";
import { CustomEmojiCell, StandardEmojiCell, type EmojiContextMenuHandler } from "./EmojiGrid.js";

export interface EmojiSearchMatches {
  custom: CustomEmoji[];
  /** Native characters. */
  standard: string[];
}

export function EmojiSearchInput({ search, onSearchChange, searchRef }: {
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  return (
    <div className="emoji-picker-search">
      <input
        ref={searchRef}
        className="emoji-picker-search-input"
        placeholder="Search emoji..."
        value={search}
        onChange={(e) => onSearchChange(e.target.value)}
      />
    </div>
  );
}

export function EmojiSearchResults({ pending, matches, query, standardFavorites, customFavoriteIds, onSelect, onEmojiContextMenu }: {
  pending: boolean;
  matches: EmojiSearchMatches | null;
  query: string;
  standardFavorites: Set<string>;
  customFavoriteIds: Set<string>;
  onSelect: (emoji: string) => void;
  onEmojiContextMenu: EmojiContextMenuHandler;
}) {
  if (pending) {
    return (
      <div className="emoji-picker-searching">
        <div className="loading-spinner" />
      </div>
    );
  }
  if (!matches) return null;
  if (matches.custom.length === 0 && matches.standard.length === 0) {
    return <div className="emoji-picker-no-results">No results for "{query}"</div>;
  }

  const cellProps = { onSelect, onContextMenu: onEmojiContextMenu };
  return (
    <div>
      {matches.custom.length > 0 && (
        <>
          <div className="emoji-picker-section-header">Custom Emoji</div>
          <div className="emoji-picker-grid">
            {matches.custom.map((emoji) => (
              <CustomEmojiCell key={emoji.id} emoji={emoji} isFavorite={customFavoriteIds.has(emoji.id)} {...cellProps} />
            ))}
          </div>
        </>
      )}
      {matches.standard.length > 0 && (
        <>
          <div className="emoji-picker-section-header">Standard Emoji</div>
          <div className="emoji-picker-grid">
            {matches.standard.map((native) => (
              <StandardEmojiCell key={native} native={native} isFavorite={standardFavorites.has(native)} {...cellProps} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
