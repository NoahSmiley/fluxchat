import { memo, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Avatar, Tooltip } from "@/components/ui/index.js";
import type { ReplyQuote } from "./renderMessage.js";
import { formatClock, formatFullDate, formatShortDateTime } from "./time.js";

export interface MessageRowProps {
  id: string;
  /** First of its group: avatar, name and time. Otherwise compact, with the time in the gutter on hover. */
  head: boolean;
  authorName: string;
  authorImage?: string | null;
  createdAt: string;
  editedAt?: string | null;
  html: string;
  emojiOnly?: boolean;
  /** The text is a single link: an image or GIF embed of it stands in for it. */
  linkOnly?: boolean;
  reply?: ReplyQuote | null;
  /** The reply quote's author, for its small avatar. */
  replyAuthorImage?: string | null;
  mentionsMe?: boolean;
  own?: boolean;
  /** Search results: the channel it came from, and the full date instead of the clock. */
  channelLabel?: string | null;
  /** The hover toolbar is open on this row (its menu or picker is showing). */
  active?: boolean;
  /** Briefly marked after jumping to it from a reply quote. */
  flash?: boolean;
  /** Arrived while you were looking: rises in. */
  fresh?: boolean;
  /** Is the roving focus target among rows (tabIndex 0). */
  focusTarget?: boolean;
  /** Replaces the body while editing. */
  editor?: ReactNode;
  /** Attachments, embeds, reactions. */
  extras?: ReactNode;
  /** Rendered only while hovered or active. */
  toolbar?: ReactNode;
  onHover?: (id: string | null) => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>, id: string) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>, id: string) => void;
  /** Focus entering or leaving the row (and its toolbar), for keyboard users' toolbar. */
  onFocusChange?: (id: string, focused: boolean, e: FocusEvent<HTMLDivElement>) => void;
  onReplyClick?: (id: string) => void;
}

function Time({ createdAt, full, className }: { createdAt: string; full: boolean; className: string }) {
  return (
    <Tooltip content={formatFullDate(createdAt)} delay={700}>
      <time className={className} dateTime={createdAt}>{full ? formatShortDateTime(createdAt) : formatClock(createdAt)}</time>
    </Tooltip>
  );
}

/**
 * One message in a list: no card, a hover tint, and a floating toolbar. Group heads carry the
 * avatar, name and time; follow-ups keep only the text, with the time in the gutter on hover.
 */
export const MessageRow = memo(function MessageRow({
  id, head, authorName, authorImage, createdAt, editedAt, html, emojiOnly, linkOnly, reply, replyAuthorImage, mentionsMe, own,
  channelLabel, active, flash, fresh, focusTarget, editor, extras, toolbar, onHover, onContextMenu, onKeyDown, onFocusChange,
  onReplyClick,
}: MessageRowProps) {
  const searchResult = channelLabel !== undefined && channelLabel !== null;
  return (
    <div
      className="msg"
      role="listitem"
      tabIndex={focusTarget ? 0 : -1}
      data-message-id={id}
      data-head={head || undefined}
      data-mention={mentionsMe || undefined}
      data-own={own || undefined}
      data-active={active || undefined}
      data-flash={flash || undefined}
      data-fresh={fresh || undefined}
      data-editing={editor ? "" : undefined}
      onMouseEnter={() => onHover?.(id)}
      onMouseLeave={() => onHover?.(null)}
      onContextMenu={(e) => onContextMenu?.(e, id)}
      onKeyDown={(e) => onKeyDown?.(e, id)}
      onFocus={(e) => onFocusChange?.(id, true, e)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusChange?.(id, false, e);
      }}
    >
      {reply && (
        <button type="button" className="msg-reply" onClick={() => onReplyClick?.(id)} tabIndex={-1}>
          <Avatar name={reply.author} src={replyAuthorImage} size={16} decorative />
          <span className="msg-reply-author">{reply.author}</span>
          <span className="msg-reply-text">{reply.text}</span>
        </button>
      )}
      {head ? (
        <>
          <Avatar name={authorName} src={authorImage} size={40} decorative className="msg-avatar" />
          <div className="msg-header">
            <span className="msg-author">{authorName}</span>
            {searchResult && <span className="msg-channel">in {channelLabel}</span>}
            <Time createdAt={createdAt} full={searchResult} className="msg-time" />
          </div>
        </>
      ) : (
        <>
          {/* Follow-ups still say who wrote them, to a screen reader. */}
          <span className="msg-follow-author">{authorName}</span>
          <Time createdAt={createdAt} full={false} className="msg-gutter-time" />
        </>
      )}
      {editor ?? (
        <div className="msg-body" data-emoji-only={emojiOnly || undefined} data-link-only={linkOnly || undefined}>
          <span dangerouslySetInnerHTML={{ __html: html }} />
          {editedAt && (
            <Tooltip content={`Edited ${formatFullDate(editedAt)}`}>
              <span className="msg-edited" tabIndex={-1}>(edited)</span>
            </Tooltip>
          )}
        </div>
      )}
      {extras}
      {toolbar}
    </div>
  );
});
