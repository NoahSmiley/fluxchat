import { lazy, Suspense, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import { Appear, Button, RollingCount } from "@/components/ui/index.js";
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
/** It drops from under the header as results open and slides back up as you go back (ui-drop). */
export function SearchResultsBar({ count, description = [], onClear, ref, ...rest }: HTMLAttributes<HTMLDivElement> & {
  count: number;
  description?: string[];
  onClear: () => void;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div {...rest} ref={ref} className="search-results-banner ui-drop" role="status">
      <span className="search-results-text">
        {count === 0
          ? "No results"
          : <><RollingCount className="search-results-count tabular-nums" value={count} /> {count === 1 ? "result" : "results"}</>}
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
      <Appear show={resultCount !== null}>
        {resultCount !== null && <SearchResultsBar count={resultCount} onClear={useChatStore.getState().clearSearch} />}
      </Appear>
    </>
  );
}
