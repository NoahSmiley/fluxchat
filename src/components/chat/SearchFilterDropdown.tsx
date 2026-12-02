import { useMemo, useRef, useImperativeHandle, type Ref } from "react";
import { User, Hash, Paperclip, AtSign, CalendarDays, Image, Video, Link, Volume2, FileText, type LucideIcon } from "lucide-react";
import type { Channel, MemberWithUser } from "@/types/shared.js";
import { avatarColor } from "@/lib/avatarColor.js";
import { SearchDatePicker, type SearchDatePickerHandle } from "./SearchDatePicker.js";

export type FilterKey = "from" | "in" | "has" | "mentions" | "before" | "on" | "after";
export type DropdownMode = "main" | FilterKey;
export type DateFilterKey = "before" | "on" | "after";

export const isDateMode = (mode: DropdownMode): mode is DateFilterKey => mode === "before" || mode === "on" || mode === "after";

export interface AppliedFilters {
  from: MemberWithUser | null;
  in: Channel | null;
  has: string | null;
  mentions: MemberWithUser | null;
  before: string | null;
  on: string | null;
  after: string | null;
}

export const NO_FILTERS: AppliedFilters = { from: null, in: null, has: null, mentions: null, before: null, on: null, after: null };

const MAX_SUGGESTIONS = 8;

const FILTER_OPTIONS: { key: FilterKey; label: string; hint: string; Icon: LucideIcon }[] = [
  { key: "from", label: "From a specific user", hint: "from: user", Icon: User },
  { key: "in", label: "Sent in a specific channel", hint: "in: channel", Icon: Hash },
  { key: "has", label: "Includes a specific type of data", hint: "has: link, image...", Icon: Paperclip },
  { key: "mentions", label: "Mentions a specific user", hint: "mentions: user", Icon: AtSign },
  { key: "before", label: "Sent before a date", hint: "before: YYYY-MM-DD", Icon: CalendarDays },
  { key: "on", label: "Sent on a specific date", hint: "on: YYYY-MM-DD", Icon: CalendarDays },
  { key: "after", label: "Sent after a date", hint: "after: YYYY-MM-DD", Icon: CalendarDays },
];

const HAS_OPTIONS: { value: string; label: string; Icon: LucideIcon }[] = [
  { value: "image", label: "Image", Icon: Image },
  { value: "video", label: "Video", Icon: Video },
  { value: "link", label: "Link", Icon: Link },
  { value: "sound", label: "Sound", Icon: Volume2 },
  { value: "file", label: "File", Icon: FileText },
  { value: "event", label: "Event", Icon: CalendarDays },
];

/** Lets the search input drive the highlighted row with the keyboard. */
export interface SearchFilterDropdownHandle {
  itemCount: () => number;
  pick: (index: number) => void;
}

/** mousedown + preventDefault keeps focus (and the dropdown) on the search input. */
const keepFocus = (action: () => void) => (e: React.MouseEvent) => {
  e.preventDefault();
  action();
};

export function SearchFilterDropdown({ ref, mode, selectedIndex, query, members, textChannels, userStatuses, filters, onChooseFilter, onApply }: {
  ref: Ref<SearchFilterDropdownHandle>;
  mode: DropdownMode;
  selectedIndex: number;
  /** What's typed after the active `keyword:`. */
  query: string;
  members: MemberWithUser[];
  textChannels: Channel[];
  userStatuses: Record<string, string>;
  filters: AppliedFilters;
  onChooseFilter: (key: FilterKey) => void;
  onApply: <K extends FilterKey>(key: K, value: NonNullable<AppliedFilters[K]>) => void;
}) {
  const datePickerRef = useRef<SearchDatePickerHandle>(null);
  const q = query.toLowerCase();
  const matchingMembers = useMemo(
    () => members.filter((m) => m.username.toLowerCase().includes(q)).slice(0, MAX_SUGGESTIONS),
    [members, q],
  );
  const matchingChannels = useMemo(
    () => textChannels.filter((c) => c.name.toLowerCase().includes(q)).slice(0, MAX_SUGGESTIONS),
    [textChannels, q],
  );
  const unusedFilters = FILTER_OPTIONS.filter((opt) => filters[opt.key] === null);

  const pickMember = (member: MemberWithUser) => onApply(mode === "mentions" ? "mentions" : "from", member);

  useImperativeHandle(ref, () => ({
    itemCount: () => {
      if (mode === "from" || mode === "mentions") return matchingMembers.length;
      if (mode === "in") return matchingChannels.length;
      if (mode === "has") return HAS_OPTIONS.length;
      return isDateMode(mode) ? 1 : unusedFilters.length;
    },
    pick: (index) => {
      if (mode === "from" || mode === "mentions") {
        const member = matchingMembers[index];
        if (member) pickMember(member);
      } else if (mode === "in") {
        const channel = matchingChannels[index];
        if (channel) onApply("in", channel);
      } else if (mode === "has") {
        const option = HAS_OPTIONS[index];
        if (option) onApply("has", option.value);
      } else if (isDateMode(mode)) {
        datePickerRef.current?.apply();
      } else {
        const option = unusedFilters[index];
        if (option) onChooseFilter(option.key);
      }
    },
  }));

  const rowClass = (base: string, index: number) => `${base} ${index === selectedIndex ? "selected" : ""}`;

  return (
    <div className="search-filter-dropdown">
      {mode === "main" && unusedFilters.length > 0 && (
        <>
          <div className="search-filter-section-label">Filters</div>
          {unusedFilters.map((opt, i) => (
            <button key={opt.key} className={rowClass("search-filter-option", i)} onMouseDown={keepFocus(() => onChooseFilter(opt.key))}>
              <div className="search-filter-option-left">
                <div className="search-filter-option-icon"><opt.Icon size={14} /></div>
                <div className="search-filter-option-text">
                  <span className="search-filter-option-label">{opt.label}</span>
                  <span className="search-filter-option-hint">{opt.hint}</span>
                </div>
              </div>
              <span className="search-filter-option-keyword">{opt.key}:</span>
            </button>
          ))}
        </>
      )}

      {(mode === "from" || mode === "mentions") && (
        <>
          <div className="search-filter-section-label">{mode === "from" ? "From User" : "Mentions User"}</div>
          {matchingMembers.length === 0 && <div className="search-filter-empty">No users found</div>}
          {matchingMembers.map((m, i) => (
            <button key={m.userId} className={rowClass("search-filter-item", i)} onMouseDown={keepFocus(() => pickMember(m))}>
              <div className="search-filter-avatar-wrapper">
                {m.image ? (
                  <img src={m.image} alt={m.username} className="search-filter-avatar" />
                ) : (
                  <span className="search-filter-avatar search-filter-avatar-fallback" style={{ background: avatarColor(m.username) }}>
                    {m.username.charAt(0).toUpperCase()}
                  </span>
                )}
                <span className={`search-filter-status-dot ${userStatuses[m.userId] ?? "offline"}`} />
              </div>
              <span className="search-filter-item-name">{m.username}</span>
            </button>
          ))}
        </>
      )}

      {mode === "in" && (
        <>
          <div className="search-filter-section-label">In Channel</div>
          {matchingChannels.length === 0 && <div className="search-filter-empty">No channels found</div>}
          {matchingChannels.map((c, i) => (
            <button key={c.id} className={rowClass("search-filter-item", i)} onMouseDown={keepFocus(() => onApply("in", c))}>
              <Hash size={13} className="search-filter-channel-icon" />
              <span className="search-filter-item-name">{c.name}</span>
            </button>
          ))}
        </>
      )}

      {mode === "has" && (
        <>
          <div className="search-filter-section-label">Media / Content Type</div>
          <div className="search-has-options">
            {HAS_OPTIONS.map((opt, i) => (
              <button key={opt.value} className={rowClass("search-filter-item search-has-item", i)} onMouseDown={keepFocus(() => onApply("has", opt.value))}>
                <opt.Icon size={13} />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {isDateMode(mode) && (
        <SearchDatePicker ref={datePickerRef} mode={mode} initialDate={query || null} onApply={(date) => onApply(mode, date)} />
      )}
    </div>
  );
}
