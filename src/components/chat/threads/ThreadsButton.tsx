import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowLeft, ChevronRight, Search } from "lucide-react";
import type { Thread } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { activeThreadsOf, useThreadStore } from "@/stores/chat/threads.js";
import { Button, IconButton, Input, Popover, SlideSwap, Spinner, sideInOrder } from "@/components/ui/index.js";
import { formatLastActivity, messageCountLabel, ThreadPeople } from "./ThreadLine.js";
import { ThreadIcon } from "./ThreadIcon.js";
import "./threads.css";

/** How long typing in the archived threads' search waits before asking. */
const SEARCH_DELAY_MS = 250;

/**
 * The channel header's threads button, saying how many are active: its active threads, the most
 * recently active first, and behind a quiet Archived threads its archived ones, searchable by name.
 */
export function ThreadsButton() {
  const channelId = useChatStore((s) => s.activeChannelId);
  const count = useThreadStore((s) => (channelId ? activeThreadsOf(s.threads, channelId).length : 0));
  const [open, setOpen] = useState(false);
  if (!channelId) return null;
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={<IconButton label="Threads" icon={<ThreadIcon />} count={count} />}
      side="bottom"
      align="end"
      flush
      aria-label="Threads"
      className="threads-popover"
    >
      <ThreadsList key={channelId} channelId={channelId} onOpen={() => setOpen(false)} />
    </Popover>
  );
}

function ThreadsList({ channelId, onOpen }: { channelId: string; onOpen: () => void }) {
  const [view, setView] = useState<"active" | "archived">("active");
  const open = (thread: Thread) => {
    onOpen();
    void useThreadStore.getState().openThread(thread.id);
  };
  // Archived is a step on (it comes in from the right), and back is back (from the left).
  return (
    <div className="threads-swap-clip">
      <SlideSwap swapKey={view} from={sideInOrder(["active", "archived"], "x")}>
        {view === "active"
          ? <ActiveThreads channelId={channelId} onOpen={open} onArchived={() => setView("archived")} />
          : <ArchivedThreads channelId={channelId} onOpen={open} onBack={() => setView("active")} />}
      </SlideSwap>
    </div>
  );
}

function ActiveThreads({ channelId, onOpen, onArchived }: { channelId: string; onOpen: (thread: Thread) => void; onArchived: () => void }) {
  // The most recently active first.
  const active = [...useThreadStore(useShallow((s) => activeThreadsOf(s.threads, channelId)))]
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  return (
    <div className="threads-list">
      {active.length > 0 ? (
        <div className="threads-list-rows" role="group" aria-label="Active threads">
          {active.map((thread) => <ThreadRow key={thread.id} thread={thread} onOpen={onOpen} />)}
        </div>
      ) : (
        <p className="threads-list-empty">No active threads. To start one, point at a message and choose Create thread.</p>
      )}
      <div className="threads-list-foot">
        <button type="button" className="threads-list-archived" onClick={onArchived}>
          <span>Archived threads</span>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ArchivedThreads({ channelId, onOpen, onBack }: { channelId: string; onOpen: (thread: Thread) => void; onBack: () => void }) {
  const channelName = useChatStore((s) => s.channels.find((c) => c.id === channelId)?.name ?? "");
  const archived = useThreadStore((s) => (s.archived?.channelId === channelId ? s.archived : null));
  const { loadArchived } = useThreadStore.getState();
  const [search, setSearch] = useState("");
  // At once when it opens, then as you stop typing.
  useEffect(() => {
    const timer = setTimeout(() => void loadArchived(channelId, { search }), search ? SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [channelId, search, loadArchived]);

  // What the last answer said, kept while the next search waits; a spinner only with nothing to show.
  const list = archived && !(archived.loading && archived.items.length === 0) ? archived : null;
  return (
    <div className="threads-list">
      <div className="threads-list-head">
        <IconButton label="Back to active threads" icon={<ArrowLeft />} size="sm" onClick={onBack} />
        <h3 className="threads-list-title">Archived threads</h3>
      </div>
      <div className="threads-list-search">
        <Input
          icon={<Search />}
          value={search}
          placeholder="Search archived threads"
          aria-label="Search archived threads"
          autoFocus
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {!list ? (
        <div className="threads-list-loading"><Spinner size={16} label="Loading archived threads" /></div>
      ) : list.items.length > 0 ? (
        <div className="threads-list-rows" role="group" aria-label="Archived threads">
          {list.items.map((thread) => <ThreadRow key={thread.id} thread={thread} onOpen={onOpen} />)}
        </div>
      ) : (
        <p className="threads-list-empty">{list.search ? "No archived threads match." : `No archived threads in ${channelName}.`}</p>
      )}
      {list?.hasMore && (
        <div className="threads-list-more">
          <Button size="sm" variant="ghost" loading={list.loading} onClick={() => void loadArchived(channelId, { more: true })}>Show more</Button>
        </div>
      )}
    </div>
  );
}

/** A thread in the list: its name, then who wrote in it last, how many messages and when the last came. */
function ThreadRow({ thread, onOpen }: { thread: Thread; onOpen: (thread: Thread) => void }) {
  return (
    <button type="button" className="threads-list-row" onClick={() => onOpen(thread)}>
      <span className="threads-list-name">{thread.name}</span>
      <span className="threads-list-meta">
        <ThreadPeople ids={thread.recentSenderIds} size={16} />
        <span className="tabular-nums">
          {messageCountLabel(thread.messageCount)}
          {thread.messageCount > 0 && <> · {formatLastActivity(thread.lastMessageAt)}</>}
        </span>
      </span>
    </button>
  );
}
