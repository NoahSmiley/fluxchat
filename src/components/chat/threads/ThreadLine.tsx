import { memo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { MemberWithUser, Thread } from "@/types/shared.js";
import { displayName } from "@/lib/names.js";
import { useChatStore } from "@/stores/chat/index.js";
import { defaultThreadName, openThreadId, useThreadStore } from "@/stores/chat/threads.js";
import { Avatar } from "@/components/ui/index.js";
import { daysAgo, formatClock, formatDayLabel } from "../time.js";
import { ThreadIcon } from "./ThreadIcon.js";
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
 * The name a card shows: none when it is the start of the message itself (the name a thread gets
 * unless someone gives one), which the card hangs right under.
 */
function shownThreadName(thread: Pick<Thread, "name">, starterContent: string): string | null {
  return thread.name === defaultThreadName({ content: starterContent }) ? null : thread.name;
}

/** The members among `ids`, in that order (someone who has left has no face here). */
function useMembers(ids: string[] | undefined): MemberWithUser[] {
  return useChatStore(useShallow((s) => (ids ?? []).flatMap((id) => s.members.find((m) => m.userId === id) ?? [])));
}

/** The last few people who wrote in a thread, as overlapping faces (none for a thread no one wrote in). */
export function ThreadPeople({ ids, size = 18 }: { ids: string[] | undefined; size?: number }) {
  const people = useMembers(ids);
  if (people.length === 0) return null;
  return (
    <span className="thread-people" aria-hidden="true" style={{ "--face": `${size}px` }}>
      {people.map((m) => <Avatar key={m.userId} name={displayName(m)} src={m.image} size={size} decorative />)}
    </span>
  );
}

/**
 * Under a message that started a thread, joined to it by a quiet line from the author's side (the
 * reply quote's spine, turned down): a card with the thread's name (when someone named it), the
 * last few people who wrote in it, how many messages it has and when the last came, and
 * "Archived" once it is. Cyan only once there is something new in it for you. It opens the thread
 * beside the channel; the open one takes the active tint.
 */
export const ThreadLine = memo(function ThreadLine({ thread, starterContent, onOpen }: {
  thread: Thread;
  /** The message's own text: a name that only repeats its start isn't said again. */
  starterContent: string;
  onOpen: (threadId: string) => void;
}) {
  const unread = useChatStore((s) => s.unreadChannels.has(thread.id) || (s.mentionCounts[thread.id] ?? 0) > 0);
  const active = useThreadStore((s) => openThreadId(s) === thread.id);
  const name = shownThreadName(thread, starterContent);
  const count = messageCountLabel(thread.messageCount);
  return (
    <>
      <span className="thread-spine" aria-hidden="true" />
      <button
        type="button"
        className="thread-line"
        data-unread={(unread && !active) || undefined}
        data-active={active || undefined}
        aria-label={`Thread ${thread.name}, ${count.toLowerCase()}${unread && !active ? ", unread" : ""}${thread.archived ? ", archived" : ""}`}
        onClick={() => onOpen(thread.id)}
      >
        <ThreadIcon className="thread-line-icon" aria-hidden="true" />
        {name && <span className="thread-line-name">{name}</span>}
        <ThreadPeople ids={thread.recentSenderIds} />
        <span className="thread-line-count tabular-nums">{count}</span>
        {thread.messageCount > 0 && <span className="thread-line-time tabular-nums">{formatLastActivity(thread.lastMessageAt)}</span>}
        {thread.archived && <span className="thread-line-time">Archived</span>}
      </button>
    </>
  );
});
