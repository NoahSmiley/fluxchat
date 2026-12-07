import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { MessagesSquare } from "lucide-react";
import type { Thread } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { activeThreadsOf, useThreadStore } from "@/stores/chat/threads.js";
import { Button, IconButton, Popover, Spinner } from "@/components/ui/index.js";
import { formatLastActivity, messageCountLabel } from "./ThreadLine.js";
import "./threads.css";

/** The channel header's threads button: the channel's active threads, then its archived ones. */
export function ThreadsButton() {
  const channelId = useChatStore((s) => s.activeChannelId);
  const [open, setOpen] = useState(false);
  if (!channelId) return null;
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={<IconButton label="Threads" icon={<MessagesSquare />} />}
      side="bottom"
      align="end"
      flush
      aria-label="Threads"
      className="threads-popover"
    >
      <ThreadsList channelId={channelId} onOpen={() => setOpen(false)} />
    </Popover>
  );
}

function ThreadsList({ channelId, onOpen }: { channelId: string; onOpen: () => void }) {
  // The most recently active first.
  const active = [...useThreadStore(useShallow((s) => activeThreadsOf(s.threads, channelId)))]
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  const archived = useThreadStore((s) => (s.archived?.channelId === channelId ? s.archived : null));
  const { loadArchived } = useThreadStore.getState();
  useEffect(() => {
    void loadArchived(channelId);
  }, [channelId, loadArchived]);

  const open = (thread: Thread) => {
    onOpen();
    void useThreadStore.getState().openThread(thread.id);
  };
  const loadingFirst = !archived || (archived.loading && archived.items.length === 0);
  return (
    <div className="threads-list">
      {active.length > 0 && <Section label="Active" threads={active} onOpen={open} />}
      {archived && archived.items.length > 0 && <Section label="Archived" threads={archived.items} onOpen={open} />}
      {archived?.hasMore && (
        <div className="threads-list-more">
          <Button size="sm" variant="ghost" loading={archived.loading} onClick={() => void loadArchived(channelId, true)}>Show more</Button>
        </div>
      )}
      {active.length === 0 && loadingFirst && <div className="threads-list-loading"><Spinner size={16} label="Loading threads" /></div>}
      {active.length === 0 && !loadingFirst && archived?.items.length === 0 && (
        <p className="threads-list-empty">No threads yet. Start one from a message's menu.</p>
      )}
    </div>
  );
}

function Section({ label, threads, onOpen }: { label: string; threads: Thread[]; onOpen: (thread: Thread) => void }) {
  return (
    <section className="threads-list-section" aria-label={`${label} threads`}>
      <h3 className="threads-list-label type-2xs">{label}</h3>
      {threads.map((thread) => (
        <button key={thread.id} type="button" className="threads-list-row" onClick={() => onOpen(thread)}>
          <span className="threads-list-name">{thread.name}</span>
          <span className="threads-list-meta tabular-nums">
            {messageCountLabel(thread.messageCount)}
            {thread.messageCount > 0 && <> · {formatLastActivity(thread.lastMessageAt)}</>}
          </span>
        </button>
      ))}
    </section>
  );
}
