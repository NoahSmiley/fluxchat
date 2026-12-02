import { useState, useRef, useMemo, useEffect, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Search, X } from "lucide-react";
import { useChatStore } from "@/stores/chat/index.js";
import { SearchFilterTag } from "./SearchFilterTag.js";
import {
  SearchFilterDropdown,
  isDateMode,
  NO_FILTERS,
  type AppliedFilters,
  type DropdownMode,
  type FilterKey,
  type SearchFilterDropdownHandle,
} from "./SearchFilterDropdown.js";

/** A trailing `keyword:value` being typed, e.g. "from:ali". */
const KEYWORD_REGEX = /(from|in|has|mentions|before|on|after):(\S*)$/i;
/** Delay before closing on blur, so a click inside the dropdown lands first. */
const BLUR_CLOSE_MS = 150;

const TAG_ORDER: FilterKey[] = ["from", "in", "has", "mentions", "before", "on", "after"];

function tagValue(key: FilterKey, filters: AppliedFilters): string | null {
  switch (key) {
    case "from": return filters.from?.username ?? null;
    case "mentions": return filters.mentions?.username ?? null;
    case "in": return filters.in ? `#${filters.in.name}` : null;
    default: return filters[key];
  }
}

export function SearchBar() {
  const { members, channels, userStatuses, searchResults, searchFilters, searchMessages, searchUserActivity, clearSearch } =
    useChatStore(useShallow((s) => ({
      members: s.members, channels: s.channels, userStatuses: s.userStatuses,
      searchResults: s.searchResults, searchFilters: s.searchFilters,
      searchMessages: s.searchMessages, searchUserActivity: s.searchUserActivity, clearSearch: s.clearSearch,
    })));

  const [input, setInput] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<DropdownMode>("main");
  const [keywordQuery, setKeywordQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [filters, setFilters] = useState(NO_FILTERS);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<SearchFilterDropdownHandle>(null);
  const textChannels = useMemo(() => channels.filter((c) => c.type === "text"), [channels]);

  // The store's search was cleared elsewhere (e.g. switching channels): reset the bar too.
  useEffect(() => {
    const cleared = searchResults === null && !searchFilters.fromUserId && !searchFilters.inChannelId
      && !searchFilters.has && !searchFilters.mentionsUserId && !searchFilters.before && !searchFilters.on && !searchFilters.after;
    if (!cleared) return;
    setFilters(NO_FILTERS);
    setInput("");
  }, [searchResults, searchFilters]);

  const hasFilter = TAG_ORDER.some((key) => filters[key] !== null);
  const typingKeyword = KEYWORD_REGEX.test(input);

  function resetDropdown(nextMode: DropdownMode = "main") {
    setMode(nextMode);
    setKeywordQuery("");
    setSelectedIndex(-1);
  }

  function handleInputChange(value: string) {
    setInput(value);
    const match = value.match(KEYWORD_REGEX);
    if (match) {
      setMode(match[1].toLowerCase() as FilterKey);
      setKeywordQuery(match[2]);
      setSelectedIndex(-1);
      setIsOpen(true);
    } else {
      resetDropdown();
    }
  }

  function applyFilter<K extends FilterKey>(key: K, value: NonNullable<AppliedFilters[K]>) {
    setFilters((f) => ({ ...f, [key]: value }));
    // Drop the "key:partial" that was being typed.
    setInput((v) => v.replace(new RegExp(`(^|\\s)${key}:\\S*$`, "i"), "$1").trim());
    resetDropdown();
    inputRef.current?.focus();
  }

  function chooseFilter(key: FilterKey) {
    resetDropdown(key);
    if (!input.endsWith(`${key}:`)) setInput((v) => (v ? `${v} ${key}:` : `${key}:`));
    inputRef.current?.focus();
  }

  function submit() {
    const text = input.trim();
    setIsOpen(false);
    // A bare username (or @username) shows that user's messages and mentions of them.
    if (!typingKeyword) {
      const name = text.replace(/^@/, "").toLowerCase();
      const member = name ? members.find((m) => m.username.toLowerCase() === name) : undefined;
      if (member) {
        searchUserActivity(member.userId, member.username);
        setInput("");
        return;
      }
    }
    const query = typingKeyword ? "" : text;
    if (!query && !hasFilter) return;
    searchMessages(query, {
      fromUserId: filters.from?.userId,
      fromUsername: filters.from?.username,
      inChannelId: filters.in?.id,
      inChannelName: filters.in?.name,
      has: filters.has ?? undefined,
      mentionsUserId: filters.mentions?.userId,
      mentionsUsername: filters.mentions?.username,
      before: filters.before ?? undefined,
      on: filters.on ?? undefined,
      after: filters.after ?? undefined,
    });
  }

  function clear() {
    clearSearch();
    setFilters(NO_FILTERS);
    setInput("");
    setIsOpen(false);
    inputRef.current?.focus();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") return setIsOpen(false);
    if (e.key === "Enter") {
      e.preventDefault();
      if (!isOpen) submit();
      else if (isDateMode(mode)) dropdownRef.current?.pick(0);
      else if (selectedIndex >= 0) dropdownRef.current?.pick(selectedIndex);
      else submit();
      return;
    }
    if (!isOpen) return;
    const count = dropdownRef.current?.itemCount() ?? 0;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, count - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, -1));
    }
  }

  return (
    <div className="search-bar" ref={containerRef}>
      <div className="search-bar-inner" onClick={() => { setIsOpen(true); inputRef.current?.focus(); }}>
        {TAG_ORDER.map((key) => {
          const value = tagValue(key, filters);
          return value && (
            <SearchFilterTag key={key} label={key} value={value} onRemove={() => setFilters((f) => ({ ...f, [key]: null }))} />
          );
        })}
        <input
          ref={inputRef}
          type="text"
          placeholder="Search..."
          value={input}
          onChange={(e) => handleInputChange(e.target.value)}
          onFocus={() => setIsOpen(true)}
          onBlur={(e) => {
            if (!containerRef.current?.contains(e.relatedTarget as Node)) setTimeout(() => setIsOpen(false), BLUR_CLOSE_MS);
          }}
          onKeyDown={handleKeyDown}
        />
      </div>

      {searchResults !== null ? (
        <button type="button" className="search-bar-action-btn" onClick={clear} title="Clear search">
          <X size={13} />
        </button>
      ) : (
        <button type="button" className="search-bar-action-btn" onClick={submit} title="Search" disabled={!hasFilter && !input.trim()}>
          <Search size={13} />
        </button>
      )}

      {isOpen && (
        <SearchFilterDropdown
          ref={dropdownRef}
          mode={mode}
          selectedIndex={selectedIndex}
          query={keywordQuery}
          members={members}
          textChannels={textChannels}
          userStatuses={userStatuses}
          filters={filters}
          onChooseFilter={chooseFilter}
          onApply={applyFilter}
        />
      )}
    </div>
  );
}
