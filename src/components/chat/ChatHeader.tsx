import { lazy, Suspense } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import type { SearchFilters } from "@/stores/chat/types.js";

const SearchBar = lazy(() => import("./SearchBar.js").then((m) => ({ default: m.SearchBar })));

function describeSearch(query: string, filters: SearchFilters): string[] {
  const parts: string[] = [];
  if (query) parts.push(`"${query}"`);
  if (filters.fromUsername) parts.push(`from ${filters.fromUsername}`);
  if (filters.inChannelName) parts.push(`in #${filters.inChannelName}`);
  if (filters.has) parts.push(`has: ${filters.has}`);
  if (filters.mentionsUsername) parts.push(`mentions @${filters.mentionsUsername}`);
  if (filters.before) parts.push(`before ${filters.before}`);
  if (filters.on) parts.push(`on ${filters.on}`);
  if (filters.after) parts.push(`after ${filters.after}`);
  return parts;
}

export function ChatHeader() {
  const { channelName, resultCount, searchQuery, searchFilters } = useChatStore(useShallow((s) => ({
    channelName: s.channels.find((c) => c.id === s.activeChannelId)?.name,
    resultCount: s.searchResults?.length ?? null,
    searchQuery: s.searchQuery,
    searchFilters: s.searchFilters,
  })));
  const description = describeSearch(searchQuery, searchFilters);

  return (
    <>
      <div className="chat-header">
        <span className="chat-header-channel">{channelName}</span>
        <div className="chat-header-actions">
          <Suspense fallback={null}><SearchBar /></Suspense>
        </div>
      </div>

      {resultCount !== null && (
        <div className="search-results-banner">
          {resultCount} result{resultCount !== 1 ? "s" : ""}
          {description.length > 0 && ` — ${description.join(", ")}`}
        </div>
      )}
    </>
  );
}
