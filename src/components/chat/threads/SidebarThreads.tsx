import type { CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import { activeThreadsOf, openThreadId, useThreadStore } from "@/stores/chat/threads.js";
import { Appear, Badge } from "@/components/ui/index.js";
import { ThreadIcon } from "./ThreadIcon.js";
import "./threads.css";

/**
 * A text channel's active threads in the sidebar, under its row: indented and smaller, with the
 * marks channel rows have (unread, mentions, muted with their channel). Archived threads leave.
 */
export function SidebarThreads({ channelId, channelName, depth, muted }: {
  channelId: string;
  channelName: string;
  /** Its channel's depth in the tree. */
  depth: number;
  /** Its channel (or category) is muted. */
  muted: boolean;
}) {
  const threads = useThreadStore(useShallow((s) => activeThreadsOf(s.threads, channelId)));
  const openId = useThreadStore((s) => openThreadId(s));
  const { unreadChannels, mentionCounts } = useChatStore(useShallow((s) => ({ unreadChannels: s.unreadChannels, mentionCounts: s.mentionCounts })));
  const { openThread } = useThreadStore.getState();
  if (threads.length === 0) return null;
  return (
    <div className="thread-rows" role="group" aria-label={`Threads in ${channelName}`} style={{ "--channel-indent": `${depth * 12}px` } as CSSProperties}>
      {threads.map((thread) => {
        const active = thread.id === openId;
        const unread = unreadChannels.has(thread.id) && !active;
        const mentions = mentionCounts[thread.id] ?? 0;
        return (
          <div key={thread.id} className="thread-row" data-glide="" data-active={active || undefined} data-unread={(unread && !muted) || undefined} data-muted={muted || undefined}>
            <button
              type="button"
              className="thread-row-main"
              aria-current={active ? "true" : undefined}
              aria-label={`${thread.name}${unread ? ", unread" : ""}${mentions > 0 ? `, ${mentions} mentions` : ""}`}
              onClick={() => void openThread(thread.id)}
            >
              <ThreadIcon className="thread-row-icon" aria-hidden="true" />
              <span className="thread-row-name truncate">{thread.name}</span>
            </button>
            <Appear show={mentions > 0}><Badge count={mentions} tone="mention" className="channel-row-badge ui-pop" /></Appear>
          </div>
        );
      })}
    </div>
  );
}
