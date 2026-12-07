import { lazy, Suspense, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import { Button } from "@/components/ui/index.js";
import { PinsButton } from "./pins/PinsButton.js";
import { ThreadsButton } from "./threads/ThreadsButton.js";

const SearchBar = lazy(() => import("./SearchBar.js").then((m) => ({ default: m.SearchBar })));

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

/**
 * "12 results" (or "No results"), with a way back to the channel. The channel's search keeps what
 * was searched for in its field; `description` says it here where a field doesn't.
 */
export function SearchResultsBar({ count, description = [], onClear }: { count: number; description?: string[]; onClear: () => void }) {
  return (
    <div className="search-results-banner" role="status">
      <span className="search-results-text">
        {count === 0
          ? "No results"
          : <><span className="search-results-count tabular-nums">{count}</span> {count === 1 ? "result" : "results"}</>}
        {description.length > 0 && <span className="search-results-query"> for {description.join(", ")}</span>}
      </span>
      <Button size="sm" variant="ghost" onClick={onClear}>Back to channel</Button>
    </div>
  );
}

export function ChatHeader() {
  const { channelName, resultCount } = useChatStore(useShallow((s) => ({
    channelName: s.channels.find((c) => c.id === s.activeChannelId)?.name,
    resultCount: s.searchResults?.length ?? null,
  })));
  const channelId = useChatStore((s) => s.activeChannelId);

  return (
    <>
      <ConversationHeader
        title={channelName}
        actions={(
          <>
            <ThreadsButton />
            {channelId && <PinsButton channelId={channelId} channelName={channelName ?? ""} />}
            <Suspense fallback={<div className="search-bar" />}><SearchBar /></Suspense>
          </>
        )}
      />
      {resultCount !== null && <SearchResultsBar count={resultCount} onClear={useChatStore.getState().clearSearch} />}
    </>
  );
}
