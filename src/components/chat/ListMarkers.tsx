import { memo, type ReactNode } from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/index.js";

/**
 * A hairline across the list with the day ("Today", "Yesterday", "Monday, November 30"), or
 * where the messages you haven't seen begin.
 */
export const Divider = memo(function Divider({ label, unread }: { label: string; unread?: boolean }) {
  return (
    <div className={unread ? "msg-divider msg-divider-unread" : "msg-divider"} role="separator" aria-label={unread ? "New messages" : label}>
      <span className="msg-divider-label">{label}</span>
    </div>
  );
});

/** The top of a conversation's history: what it is, before the first message. */
export function ChannelStart({ icon, title, description }: { icon: ReactNode; title: ReactNode; description?: ReactNode }) {
  return (
    <header className="msg-start">
      <div className="msg-start-tile" aria-hidden="true">{icon}</div>
      <h2 className="msg-start-title">{title}</h2>
      {description && <p className="msg-start-description">{description}</p>}
    </header>
  );
}

/**
 * Shown while you read back through history: how many new messages have come in, and a way back
 * to the newest.
 */
export function JumpToPresent({ newCount, since, onJump }: { newCount: number; since: string | null; onJump: () => void }) {
  return (
    <div className="msg-jump" role="status">
      <span className="msg-jump-text">
        {newCount > 0
          ? <><span className="tabular-nums">{newCount}</span> new {newCount === 1 ? "message" : "messages"}{since && <> since {since}</>}</>
          : "You're viewing older messages"}
      </span>
      <Button size="sm" variant="ghost" iconEnd={<ArrowDown />} onClick={onJump}>Jump to present</Button>
    </div>
  );
}
