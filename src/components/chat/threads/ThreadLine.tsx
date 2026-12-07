import { memo } from "react";
import { MessagesSquare } from "lucide-react";
import type { Thread } from "@/types/shared.js";
import { daysAgo, formatClock, formatDayLabel } from "../time.js";
import "./threads.css";

/** When a thread last heard from someone: the clock today, else the day ("Yesterday", "Monday, November 30"). */
export function formatLastActivity(date: string, now: Date = new Date()): string {
  return daysAgo(new Date(date), now) === 0 ? formatClock(date) : formatDayLabel(date, now);
}

/** "12 messages", "1 message", "No messages yet". */
export function messageCountLabel(count: number): string {
  return count === 0 ? "No messages yet" : `${count} ${count === 1 ? "message" : "messages"}`;
}

/**
 * The quiet line under a message that started a thread: its name, how many messages it has and
 * when the last came. It opens the thread beside the channel.
 */
export const ThreadLine = memo(function ThreadLine({ thread, onOpen }: { thread: Thread; onOpen: (threadId: string) => void }) {
  return (
    <button type="button" className="thread-line" onClick={() => onOpen(thread.id)}>
      <MessagesSquare className="thread-line-icon" aria-hidden="true" />
      <span className="thread-line-name">{thread.name}</span>
      <span className="thread-line-count tabular-nums">{messageCountLabel(thread.messageCount)}</span>
      {thread.messageCount > 0 && <span className="thread-line-time tabular-nums">{formatLastActivity(thread.lastMessageAt)}</span>}
      {thread.archived && <span className="thread-line-time">Archived</span>}
    </button>
  );
});
