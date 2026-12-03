import { lazy, Suspense, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import type { SearchFilters } from "@/stores/chat/types.js";
import { Button } from "@/components/ui/index.js";

const SearchBar = lazy(() => import("./SearchBar.js").then((m) => ({ default: m.SearchBar })));

function describeSearch(query: string, filters: SearchFilters): string[] {
  const parts: string[] = [];
  if (query) parts.push(`"${query}"`);
  if (filters.fromUsername) parts.push(`from ${filters.fromUsername}`);
  if (filters.inChannelName) parts.push(`in ${filters.inChannelName}`);
  if (filters.has) parts.push(`with a ${filters.has}`);
  if (filters.mentionsUsername) parts.push(`mentioning @${filters.mentionsUsername}`);
  if (filters.before) parts.push(`before ${filters.before}`);
  if (filters.on) parts.push(`on ${filters.on}`);
  if (filters.after) parts.push(`after ${filters.after}`);
  return parts;
}

/** The 48px bar over a conversation: what it is, and actions on the right. */
export function ConversationHeader({ icon, title, topic, actions }: {
  /** Leading mark (a DM's avatar); channels go by name alone. */
  icon?: ReactNode;
  title: ReactNode;
  topic?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="conv-header">
      {icon && <span className="conv-header-icon" aria-hidden="true">{icon}</span>}
      <h1 className="conv-header-title">{title}</h1>
      {topic && <span className="conv-header-topic">{topic}</span>}
      {actions && <div className="conv-header-actions">{actions}</div>}
    </div>
  );
}

/** "12 results for "launch" from noah", with a way back to the channel. */
export function SearchResultsBar({ count, description, onClear }: { count: number; description: string[]; onClear: () => void }) {
  return (
    <div className="search-results-banner" role="status">
      <span className="search-results-text">
        <span className="search-results-count tabular-nums">{count}</span> {count === 1 ? "result" : "results"}
        {description.length > 0 && <span className="search-results-query"> for {description.join(", ")}</span>}
      </span>
      <Button size="sm" variant="ghost" onClick={onClear}>Back to channel</Button>
    </div>
  );
}

export function ChatHeader() {
  const { channelName, resultCount, searchQuery, searchFilters, clearSearch } = useChatStore(useShallow((s) => ({
    channelName: s.channels.find((c) => c.id === s.activeChannelId)?.name,
    resultCount: s.searchResults?.length ?? null,
    searchQuery: s.searchQuery,
    searchFilters: s.searchFilters,
    clearSearch: s.clearSearch,
  })));

  return (
    <>
      <ConversationHeader
        title={channelName}
        actions={<Suspense fallback={<div className="search-bar" />}><SearchBar /></Suspense>}
      />
      {resultCount !== null && (
        <SearchResultsBar count={resultCount} description={describeSearch(searchQuery, searchFilters)} onClear={clearSearch} />
      )}
    </>
  );
}
