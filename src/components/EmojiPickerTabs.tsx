import type { RefObject } from "react";
import { emojiData, twemojiHtml } from "@/lib/emoji.js";
import { CATEGORY_ICONS, CATEGORY_NAMES, FAVORITES_ICON } from "./emojiPickerData.js";
import type { UploaderGroup } from "./EmojiGrid.js";

export function EmojiPickerTabs({ activeIndex, uploaderGroups, navRef, onSelectSection }: {
  activeIndex: number;
  uploaderGroups: UploaderGroup[];
  navRef: RefObject<HTMLDivElement | null>;
  onSelectSection: (index: number) => void;
}) {
  const tab = (index: number) => ({
    className: `emoji-category-nav-btn${activeIndex === index ? " active" : ""}`,
    onClick: () => onSelectSection(index),
  });

  return (
    <div
      className="emoji-picker-category-nav"
      ref={navRef}
      onWheel={(e) => {
        // Let a vertical mouse wheel scroll the horizontal tab strip.
        if (!navRef.current) return;
        e.preventDefault();
        navRef.current.scrollLeft += e.deltaY;
      }}
    >
      <button {...tab(0)} title="Favorites">
        <span dangerouslySetInnerHTML={{ __html: twemojiHtml(FAVORITES_ICON) }} />
      </button>
      {emojiData.categories.map((cat, i) => (
        <button key={cat.id} {...tab(i + 1)} title={CATEGORY_NAMES[cat.id] ?? cat.id}>
          <span dangerouslySetInnerHTML={{ __html: CATEGORY_ICONS[i] }} />
        </button>
      ))}
      {uploaderGroups.map((group, i) => (
        <button key={group.uploaderId} {...tab(1 + emojiData.categories.length + i)} title={group.uploaderUsername}>
          {group.uploaderImage ? (
            <img src={group.uploaderImage} alt={group.uploaderUsername} />
          ) : (
            <span className="emoji-category-nav-initials">{group.uploaderUsername.slice(0, 2).toUpperCase()}</span>
          )}
        </button>
      ))}
    </div>
  );
}
