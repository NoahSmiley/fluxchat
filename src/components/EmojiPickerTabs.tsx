import type { ReactNode } from "react";
import { Apple, Car, Clock, Flag, Heart, Leaf, Lightbulb, Search, Smile, Star, Volleyball, type LucideIcon } from "lucide-react";
import { Avatar, Tooltip } from "./ui/index.js";
import type { PickerSection } from "./emojiPickerData.js";

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  recent: Clock,
  favorites: Star,
  results: Search,
  people: Smile,
  nature: Leaf,
  foods: Apple,
  activity: Volleyball,
  places: Car,
  objects: Lightbulb,
  symbols: Heart,
  flags: Flag,
};

function iconFor(section: PickerSection): ReactNode {
  if (section.uploader) return <Avatar name={section.uploader.name} src={section.uploader.image} size={16} decorative />;
  const Icon = CATEGORY_ICONS[section.id] ?? Smile;
  return <Icon />;
}

/** The jump bar: one icon per section; the section in view is marked in the accent. */
export function EmojiPickerTabs({ sections, activeId, onJump }: {
  sections: PickerSection[];
  activeId: string | null;
  onJump: (id: string) => void;
}) {
  return (
    <nav className="ep-jump" aria-label="Emoji categories">
      {sections.map((section) => (
        <Tooltip key={section.id} content={section.title} side="bottom" describe={false}>
          <button
            type="button"
            className="ep-jump-btn"
            tabIndex={-1}
            aria-label={section.title}
            aria-current={activeId === section.id || undefined}
            onClick={() => onJump(section.id)}
          >
            {iconFor(section)}
          </button>
        </Tooltip>
      ))}
    </nav>
  );
}
