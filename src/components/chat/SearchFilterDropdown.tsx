import { useMemo, useRef, useImperativeHandle, type Ref } from "react";
import { AtSign, CalendarDays, FileText, Image, Link, MessageSquareText, Paperclip, User, Video, Volume2, type LucideIcon } from "lucide-react";
import type { Channel, MemberWithUser, PresenceStatus } from "@/types/shared.js";
import { displayName } from "@/lib/names.js";
import { Avatar } from "@/components/ui/index.js";
import { SearchDatePicker, type SearchDatePickerHandle } from "./SearchDatePicker.js";
import { SuggestionList, type Suggestion } from "./SuggestionList.js";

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

const FILTER_OPTIONS: { key: FilterKey; label: string; Icon: LucideIcon }[] = [
  { key: "from", label: "From a person", Icon: User },
  { key: "mentions", label: "Mentions a person", Icon: AtSign },
  { key: "in", label: "In a channel", Icon: MessageSquareText },
  { key: "has", label: "Has a link, image or file", Icon: Paperclip },
  { key: "before", label: "Before a date", Icon: CalendarDays },
  { key: "on", label: "On a date", Icon: CalendarDays },
  { key: "after", label: "After a date", Icon: CalendarDays },
];

const HAS_OPTIONS: { value: string; label: string; Icon: LucideIcon }[] = [
  { value: "link", label: "Link", Icon: Link },
  { value: "image", label: "Image", Icon: Image },
  { value: "video", label: "Video", Icon: Video },
  { value: "sound", label: "Sound", Icon: Volume2 },
  { value: "file", label: "File", Icon: FileText },
];

const MODE_LABELS: Record<FilterKey, string> = {
  from: "From", mentions: "Mentions", in: "In channel", has: "Has", before: "Before", on: "On", after: "After",
};

/** Lets the search field drive the highlighted row with the keyboard. */
export interface SearchFilterDropdownHandle {
  itemCount: () => number;
  pick: (index: number) => void;
  /** Date modes: move the marked day. */
  stepDate: (days: number) => void;
}

const icon = (Icon: LucideIcon) => <span className="suggest-icon"><Icon /></span>;

/** What the search field suggests: filters to add, then people, channels, kinds or a date for one. */
export function SearchFilterDropdown({ ref, id, mode, selectedIndex, onActive, query, members, textChannels, userStatuses, filters, onChooseFilter, onApply }: {
  ref: Ref<SearchFilterDropdownHandle>;
  id: string;
  mode: DropdownMode;
  selectedIndex: number;
  onActive: (index: number) => void;
  /** What's typed after the active `keyword:`. */
  query: string;
  members: MemberWithUser[];
  textChannels: Channel[];
  userStatuses: Record<string, PresenceStatus>;
  filters: AppliedFilters;
  onChooseFilter: (key: FilterKey) => void;
  onApply: <K extends FilterKey>(key: K, value: NonNullable<AppliedFilters[K]>) => void;
}) {
  const datePickerRef = useRef<SearchDatePickerHandle>(null);
  const q = query.toLowerCase();
  // Found by nickname or username; the filter itself names the username.
  const matchingMembers = useMemo(
    () => members.filter((m) => [m.username, m.nickname ?? ""].some((n) => n.toLowerCase().includes(q))).slice(0, MAX_SUGGESTIONS),
    [members, q],
  );
  const matchingChannels = useMemo(
    () => textChannels.filter((c) => c.name.toLowerCase().includes(q)).slice(0, MAX_SUGGESTIONS),
    [textChannels, q],
  );
  const unusedFilters = FILTER_OPTIONS.filter((opt) => filters[opt.key] === null);

  const { label, items, pick } = ((): { label: string; items: Suggestion[]; pick: (i: number) => void } => {
    if (mode === "from" || mode === "mentions") {
      return {
        label: MODE_LABELS[mode],
        items: matchingMembers.map((m) => ({
          key: m.userId,
          leading: <span className="suggest-avatar"><Avatar name={displayName(m)} src={m.image} size={20} status={userStatuses[m.userId] ?? "offline"} decorative /></span>,
          label: m.nickname ? <>{m.nickname}<span className="suggest-username">{m.username}</span></> : m.username,
        })),
        pick: (i) => { const m = matchingMembers[i]; if (m) onApply(mode, m); },
      };
    }
    if (mode === "in") {
      return {
        label: MODE_LABELS.in,
        items: matchingChannels.map((c) => ({ key: c.id, leading: icon(MessageSquareText), label: c.name })),
        pick: (i) => { const c = matchingChannels[i]; if (c) onApply("in", c); },
      };
    }
    if (mode === "has") {
      const options = HAS_OPTIONS.filter((o) => o.value.startsWith(q));
      return {
        label: MODE_LABELS.has,
        items: options.map((o) => ({ key: o.value, leading: icon(o.Icon), label: o.label, hint: `has:${o.value}` })),
        pick: (i) => { const o = options[i]; if (o) onApply("has", o.value); },
      };
    }
    return {
      label: "Search options",
      items: unusedFilters.map((o) => ({ key: o.key, leading: icon(o.Icon), label: o.label, hint: <kbd>{o.key}:</kbd> })),
      pick: (i) => { const o = unusedFilters[i]; if (o) onChooseFilter(o.key); },
    };
  })();

  useImperativeHandle(ref, () => ({
    itemCount: () => (isDateMode(mode) ? 1 : items.length),
    pick: (index) => {
      if (isDateMode(mode)) datePickerRef.current?.apply();
      else pick(index);
    },
    stepDate: (days) => datePickerRef.current?.step(days),
  }));

  if (isDateMode(mode)) {
    return (
      <div className="search-popover-body">
        <SearchDatePicker ref={datePickerRef} mode={mode} initialDate={query || null} onApply={(date) => onApply(mode, date)} />
      </div>
    );
  }

  return (
    <div className="search-popover-body">
      {items.length === 0 ? (
        <>
          <div className="suggest-label">{label}</div>
          <p className="search-popover-empty">{mode === "in" ? "No channels match" : mode === "main" ? "Every filter is in use" : "Nobody matches"}</p>
        </>
      ) : (
        <SuggestionList id={id} label={label} items={items} active={selectedIndex} onActive={onActive} onPick={pick} />
      )}
      {mode === "main" && (
        <p className="search-popover-tip">
          Type a name to see everything from and about that person. Enter searches.
        </p>
      )}
    </div>
  );
}
