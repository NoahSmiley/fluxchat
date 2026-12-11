import { useState, useRef, useMemo, useEffect, useId, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Search, X } from "lucide-react";
import { useChatStore } from "@/stores/chat/index.js";
import { Appear, IconButton, Popover } from "@/components/ui/index.js";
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

const TAG_ORDER: FilterKey[] = ["from", "in", "has", "mentions", "before", "on", "after"];

function tagValue(key: FilterKey, filters: AppliedFilters): string | null {
  switch (key) {
    case "from": return filters.from?.username ?? null;
    case "mentions": return filters.mentions?.username ?? null;
    case "in": return filters.in?.name ?? null;
    default: return filters[key];
  }
}

/**
 * The channel header's search: compact until focused, then wider. Filters (from:, in:, has:,
 * mentions:, before:, on:, after:) become tags inside the field; suggestions open below it and
 * follow the arrow keys while focus stays in the text.
 */
export function SearchBar() {
  const { members, channels, userStatuses, searchResults, searchQuery, searchFilters } = useChatStore(useShallow((s) => ({
    members: s.members, channels: s.channels, userStatuses: s.userStatuses, searchResults: s.searchResults,
    searchQuery: s.searchQuery, searchFilters: s.searchFilters,
  })));
  // The store's actions never change, so they are read where they're used.
  const { searchMessages, searchUserActivity, clearSearch } = useChatStore.getState();

  const listId = useId().replace(/:/g, "");
  const [input, setInput] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<DropdownMode>("main");
  const [keywordQuery, setKeywordQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [filters, setFilters] = useState(NO_FILTERS);
  const [field, setField] = useState<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<SearchFilterDropdownHandle>(null);
  const textChannels = useMemo(() => channels.filter((c) => c.type === "text"), [channels]);

  // The store's search was cleared (switching channels, Back to channel): clear the field too. A
  // search on its way (query and filters set, results not yet in) keeps what was typed.
  useEffect(() => {
    if (searchResults !== null || searchQuery || Object.values(searchFilters).some(Boolean)) return;
    setFilters(NO_FILTERS);
    setInput("");
  }, [searchResults, searchQuery, searchFilters]);

  const hasFilter = TAG_ORDER.some((key) => filters[key] !== null);
  const typingKeyword = KEYWORD_REGEX.test(input);
  const expanded = isOpen || hasFilter || input.length > 0 || searchResults !== null;

  function resetDropdown(nextMode: DropdownMode = "main") {
    setMode(nextMode);
    setKeywordQuery("");
    setSelectedIndex(nextMode === "main" ? -1 : 0);
  }

  function handleInputChange(value: string) {
    setInput(value);
    setIsOpen(true);
    const match = value.match(KEYWORD_REGEX);
    if (match) {
      setMode(match[1].toLowerCase() as FilterKey);
      setKeywordQuery(match[2]);
      setSelectedIndex(0);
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
    // A bare name (or @name) shows that person's messages and the ones mentioning them.
    if (!typingKeyword && !hasFilter) {
      const name = text.replace(/^@/, "").toLowerCase();
      const member = name ? members.find((m) => m.username.toLowerCase() === name) : undefined;
      if (member) {
        setIsOpen(false);
        searchUserActivity(member.userId, member.username);
        return;
      }
    }
    const query = typingKeyword ? "" : text;
    if (!query && !hasFilter) return;
    setIsOpen(false);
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
    resetDropdown();
    inputRef.current?.focus();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      if (isOpen && (isDateMode(mode) || selectedIndex >= 0)) dropdownRef.current?.pick(Math.max(0, selectedIndex));
      else submit();
      return;
    }
    if (e.key === "Backspace" && input === "" && hasFilter) {
      // Backspace in an empty field takes off the last tag.
      const lastKey = [...TAG_ORDER].reverse().find((key) => filters[key] !== null);
      if (lastKey) setFilters((f) => ({ ...f, [lastKey]: null }));
      return;
    }
    if (!isOpen) {
      if (e.key === "ArrowDown") setIsOpen(true);
      return;
    }
    if (isDateMode(mode)) {
      const days = { ArrowDown: 7, ArrowUp: -7, ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (days) {
        e.preventDefault();
        dropdownRef.current?.stepDate(days);
      }
      return;
    }
    const count = dropdownRef.current?.itemCount() ?? 0;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, count - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, mode === "main" ? -1 : 0));
    }
  }

  return (
    <div
      ref={setField}
      className="search-bar"
      data-expanded={expanded || undefined}
      onMouseDown={(e) => {
        if (e.target instanceof HTMLInputElement) return;
        e.preventDefault();
        inputRef.current?.focus();
        setIsOpen(true);
      }}
    >
      <Search className="search-bar-icon" aria-hidden="true" />
      {/* An applied filter inside the field: "from: noah", with a remove button. */}
      {/* Each pops into the field as it's applied, and shrinks away as it's removed. */}
      {TAG_ORDER.map((key) => {
        const value = tagValue(key, filters);
        return <Appear key={key} show={!!value}>{!!value && (
          <span className="search-tag ui-pop">
            <span className="search-tag-key">{key}:</span>
            <span className="search-tag-value">{value}</span>
            <button
              type="button"
              className="search-tag-remove"
              aria-label={`Remove ${key} filter`}
              tabIndex={-1}
              onMouseDown={(e) => {
                e.preventDefault();
                setFilters((f) => ({ ...f, [key]: null }));
              }}
            >
              <X />
            </button>
          </span>
        )}</Appear>;
      })}
      <input
        ref={inputRef}
        className="search-bar-input"
        placeholder={hasFilter ? "" : "Search"}
        aria-label="Search messages"
        role="combobox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        aria-activedescendant={isOpen && selectedIndex >= 0 && !isDateMode(mode) ? `${listId}-${selectedIndex}` : undefined}
        autoComplete="off"
        spellCheck={false}
        value={input}
        onChange={(e) => handleInputChange(e.target.value)}
        onFocus={() => setIsOpen(true)}
        onBlur={(e) => {
          const to = e.relatedTarget as HTMLElement | null;
          if (!to || !(field?.contains(to) || to.closest(".search-popover"))) setIsOpen(false);
        }}
        onKeyDown={handleKeyDown}
      />
      <Appear show={searchResults !== null || !!input || hasFilter}>
        <IconButton label={searchResults !== null ? "Clear search" : "Clear"} icon={<X />} size="sm" className="search-bar-clear ui-pop" tabIndex={-1} onClick={clear} />
      </Appear>

      {isOpen && field && (
        <Popover
          open
          anchor={field}
          anchorInside
          side="bottom"
          align="end"
          offset={6}
          flush
          autoFocus="none"
          onOpenChange={(open) => { if (!open) setIsOpen(false); }}
          className="search-popover"
          aria-label="Search options"
        >
          <SearchFilterDropdown
            ref={dropdownRef}
            id={listId}
            mode={mode}
            selectedIndex={selectedIndex}
            onActive={setSelectedIndex}
            query={keywordQuery}
            members={members}
            textChannels={textChannels}
            userStatuses={userStatuses}
            filters={filters}
            onChooseFilter={chooseFilter}
            onApply={applyFilter}
          />
        </Popover>
      )}
    </div>
  );
}
