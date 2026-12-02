import { useState, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import { customEmojiUrl, emojiData, nativeToId, twemojiHtml } from "@/lib/emoji.js";
import { CATEGORY_NAMES, FAVORITES_ICON } from "./emojiPickerData.js";

export type EmojiMenuTarget = { kind: "standard"; native: string } | { kind: "custom"; emoji: CustomEmoji };

export type EmojiContextMenuHandler = (e: React.MouseEvent, target: EmojiMenuTarget, isFavorite: boolean) => void;

export interface UploaderGroup {
  uploaderId: string;
  uploaderUsername: string;
  uploaderImage: string | null;
  emojis: CustomEmoji[];
}

interface CellProps {
  isFavorite: boolean;
  onSelect: (emoji: string) => void;
  onContextMenu: EmojiContextMenuHandler;
}

export function StandardEmojiCell({ native, isFavorite, onSelect, onContextMenu }: CellProps & { native: string }) {
  const id = nativeToId.get(native);
  return (
    <button
      className="emoji-cell"
      onClick={() => onSelect(native)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, { kind: "standard", native }, isFavorite);
      }}
      title={id ? `:${id}:` : native}
    >
      <span dangerouslySetInnerHTML={{ __html: twemojiHtml(native) }} />
    </button>
  );
}

export function CustomEmojiCell({ emoji, isFavorite, onSelect, onContextMenu }: CellProps & { emoji: CustomEmoji }) {
  const label = `:${emoji.name}:`;
  return (
    <button
      className="emoji-cell"
      onClick={() => onSelect(label)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, { kind: "custom", emoji }, isFavorite);
      }}
      title={label}
    >
      <img src={customEmojiUrl(emoji)} alt={label} className="custom-emoji" />
    </button>
  );
}

/** Defers rendering a section's cells until it scrolls near the viewport. */
function LazySection({ children, estimatedHeight, scrollContainer }: {
  children: ReactNode;
  estimatedHeight: number;
  scrollContainer: RefObject<HTMLDivElement | null>;
}) {
  const [visible, setVisible] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (visible || !el) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) setVisible(true); },
      { root: scrollContainer.current, rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, scrollContainer]);
  return (
    <div ref={ref} style={visible ? undefined : { minHeight: estimatedHeight }}>
      {visible && children}
    </div>
  );
}

const CELLS_PER_ROW = 10;
const CELL_SIZE = 32;

function Section({ id, title, count, emptyText, collapsed, onToggle, scrollRef, sectionRef, children }: {
  id: string;
  title: ReactNode;
  count: number;
  emptyText?: string;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  sectionRef: (el: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  const isCollapsed = collapsed.has(id);
  return (
    <div ref={sectionRef}>
      <div className="emoji-picker-section-header emoji-picker-section-toggle" onClick={() => onToggle(id)}>
        {title}
        <ChevronDown size={10} className={`emoji-section-chevron${isCollapsed ? " collapsed" : ""}`} />
      </div>
      {!isCollapsed && (count === 0 && emptyText ? (
        <div className="emoji-picker-empty">{emptyText}</div>
      ) : (
        <LazySection estimatedHeight={Math.ceil(count / CELLS_PER_ROW) * CELL_SIZE} scrollContainer={scrollRef}>
          <div className="emoji-picker-grid">{children}</div>
        </LazySection>
      ))}
    </div>
  );
}

interface EmojiGridProps {
  uploaderGroups: UploaderGroup[];
  customEmojis: CustomEmoji[];
  standardFavorites: Set<string>;
  customFavoriteIds: Set<string>;
  collapsed: Set<string>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Section elements in tab order: favorites, standard categories, then uploader groups. */
  sectionRefs: RefObject<(HTMLDivElement | null)[]>;
  onSelect: (emoji: string) => void;
  onToggleSection: (id: string) => void;
  onEmojiContextMenu: EmojiContextMenuHandler;
}

export function EmojiGrid({
  uploaderGroups, customEmojis, standardFavorites, customFavoriteIds, collapsed,
  scrollRef, sectionRefs, onSelect, onToggleSection, onEmojiContextMenu,
}: EmojiGridProps) {
  const cellProps = { onSelect, onContextMenu: onEmojiContextMenu };
  const sectionProps = { collapsed, onToggle: onToggleSection, scrollRef };
  const setSectionRef = (index: number) => (el: HTMLDivElement | null) => { sectionRefs.current[index] = el; };

  return (
    <>
      <Section
        {...sectionProps}
        id="favorites"
        title={<><span dangerouslySetInnerHTML={{ __html: twemojiHtml(FAVORITES_ICON) }} /> Favorites</>}
        count={standardFavorites.size + customFavoriteIds.size}
        emptyText="No favorites yet"
        sectionRef={setSectionRef(0)}
      >
        {[...standardFavorites].map((native) => (
          <StandardEmojiCell key={native} native={native} isFavorite {...cellProps} />
        ))}
        {[...customFavoriteIds].map((id) => {
          const emoji = customEmojis.find((e) => e.id === id);
          return emoji && <CustomEmojiCell key={id} emoji={emoji} isFavorite {...cellProps} />;
        })}
      </Section>

      {emojiData.categories.map((cat, i) => (
        <Section
          {...sectionProps}
          key={cat.id}
          id={cat.id}
          title={CATEGORY_NAMES[cat.id] ?? cat.id}
          count={cat.emojis.length}
          sectionRef={setSectionRef(i + 1)}
        >
          {cat.emojis.map((id) => {
            const native = emojiData.emojis[id]?.skins[0].native;
            return native && (
              <StandardEmojiCell key={id} native={native} isFavorite={standardFavorites.has(native)} {...cellProps} />
            );
          })}
        </Section>
      ))}

      {uploaderGroups.map((group, i) => (
        <Section
          {...sectionProps}
          key={group.uploaderId}
          id={group.uploaderId}
          title={<>{group.uploaderImage && <img src={group.uploaderImage} alt={group.uploaderUsername} />}{group.uploaderUsername}</>}
          count={group.emojis.length}
          sectionRef={setSectionRef(1 + emojiData.categories.length + i)}
        >
          {group.emojis.map((emoji) => (
            <CustomEmojiCell key={emoji.id} emoji={emoji} isFavorite={customFavoriteIds.has(emoji.id)} {...cellProps} />
          ))}
        </Section>
      ))}
    </>
  );
}
