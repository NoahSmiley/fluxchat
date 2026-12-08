import { memo, useCallback, useMemo, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Attachment, CustomEmoji, Embed, ForwardedMessage, Poll, Thread } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { Avatar, Tooltip } from "@/components/ui/index.js";
import { MessageAttachments } from "./MessageAttachments.js";
import { MessageEditor } from "./MessageEditor.js";
import { MessageEmbeds } from "./embeds/MessageEmbeds.js";
import { PollCard, PollMark } from "./polls/PollCard.js";
import { StickerMessage } from "./stickers/StickerMessage.js";
import { Reactions, useReactionGlide } from "./Reactions.js";
import { visibleEmbeds, type RenderedMessage } from "./renderMessage.js";
import { restoreSpoilers } from "./formatting/spoilers.js";
import { ThreadLine } from "./threads/ThreadLine.js";
import { ThreadNudge } from "./threads/ThreadNudge.js";
import { formatClock, formatFullDate, formatShortDateTime } from "./time.js";
import { PinMark } from "./pins/PinMark.js";
import { ForwardFrame } from "./forward/ForwardFrame.js";

/** For messages without reactions: one array, so rows memoized on it stay put. */
export const NO_REACTIONS: ReactionGroup[] = [];

export interface MessageRowProps {
  /**
   * A channel message, or a DM: those have no attachments, reactions or editing, and the server
   * can't unfurl them (they are end-to-end encrypted), so a DM's row gets its id and time only
   * (DMChatView).
   */
  message: {
    id: string; content?: string; createdAt: string; editedAt?: string; attachments?: Attachment[]; embeds?: Embed[]; suppressEmbeds?: boolean;
    /** Pinned (channels): when, and by whom. */
    pinnedAt?: string; pinnedBy?: string;
    /** A forward: it shows this snapshot of the original instead of its own text, files and embeds. */
    forward?: ForwardedMessage;
    /** A poll: the message's text is its question. */
    poll?: Poll;
    /** The thread it started. */
    thread?: Thread;
  };
  /**
   * A channel message: links the server hasn't unfurled yet are asked for there. Never for a DM,
   * whose links the server isn't told (MessageEmbeds).
   */
  serverPreviews?: boolean;
  /** A DM's row (DMChatView): what it shows must not tell the server which sticker it holds. */
  dm?: boolean;
  body: RenderedMessage;
  /** First of its group: avatar, name and time. Otherwise compact, with the time in the gutter on hover. */
  head: boolean;
  authorName: string;
  authorImage: string | null | undefined;
  /** The reply quote's author, for its small avatar. */
  replyAuthorImage: string | null | undefined;
  mentionsMe: boolean;
  own: boolean;
  /** Search results: the channel it came from and the full date instead of the clock; no reacting or removing embeds. */
  channelLabel?: string | null;
  /** The hover toolbar is open on this row (its menu or picker is showing). */
  active: boolean;
  /** Briefly marked after jumping to it from a reply quote. */
  flash?: boolean;
  /** Arrived while you were looking: rises in. */
  fresh?: boolean;
  /** Is the roving focus target among rows (tabIndex 0). */
  focusTarget: boolean;
  editing?: boolean;
  reactions?: ReactionGroup[];
  customEmojis?: CustomEmoji[];
  selfId?: string;
  nameOf?: (userId: string) => string;
  /** Only on the hovered row, or the one whose menu is open. */
  toolbar: ReactNode | undefined;
  onHover: (id: string | null) => void;
  onContextMenu: (e: MouseEvent<HTMLDivElement>, id: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>, id: string) => void;
  /** Focus entering or leaving the row (and its toolbar), for keyboard users' toolbar. */
  onFocusChange?: (id: string, focused: boolean, e: FocusEvent<HTMLDivElement>) => void;
  onReplyClick?: (id: string) => void;
  onToggleReaction?: (id: string, emoji: string, reacted: boolean) => void;
  onAddReaction?: (id: string, anchor: HTMLElement) => void;
  onRemoveEmbeds?: (id: string, skipConfirm: boolean) => void;
  onSaveEdit?: (id: string, text: string) => void;
  onCancelEdit?: () => void;
  /** Opens the thread the message started, from the card under it (a channel's list only). */
  onOpenThread?: (threadId: string) => void;
  /** It is collecting replies in the channel (threads/nudge.ts): it offers Continue in a thread. */
  nudge?: boolean;
  onContinueInThread?: (id: string) => void;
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
 * Every prop is a value or a callback that stays the same while the message does, so hovering, a
 * new message arriving or older ones loading re-render only the rows they change, not the whole
 * list (the lists pass stable callbacks for that).
 */
export const MessageRow = memo(function MessageRow({
  message: msg, serverPreviews, dm, body, head, authorName, authorImage, replyAuthorImage, mentionsMe, own, channelLabel, active, flash, fresh,
  focusTarget, editing, reactions, customEmojis = [], selfId, nameOf, toolbar, onHover, onContextMenu, onKeyDown, onFocusChange,
  onReplyClick, onToggleReaction, onAddReaction, onRemoveEmbeds, onSaveEdit, onCancelEdit, onOpenThread, nudge, onContinueInThread,
}: MessageRowProps) {
  const id = msg.id;
  const searchResult = channelLabel != null;
  // One object per text: React redraws the HTML whenever this object changes, which on every hover
  // would hide revealed spoilers again (and drop a selection in the text).
  const html = useMemo(() => ({ __html: body.html }), [body.html]);
  // Pinned (channels): a small mark after the text, the poll's status or the sticker.
  const pinMark = msg.pinnedAt && msg.pinnedBy ? <PinMark by={nameOf?.(msg.pinnedBy) ?? "an admin"} /> : null;
  // Spoilers revealed before stay revealed when the row is drawn again (scrolled back, edited).
  const showText = useCallback((el: HTMLSpanElement | null) => {
    if (el && body.html) restoreSpoilers(el, id);
  }, [id, body.html]);
  // The chips' motion watches only rows with chips (Reactions.tsx).
  const glide = useReactionGlide(!!reactions?.length);
  return (
    <div
      ref={glide.ref}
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
      data-editing={editing ? "" : undefined}
      onMouseEnter={() => onHover(id)}
      onMouseLeave={() => onHover(null)}
      onContextMenu={(e) => onContextMenu(e, id)}
      onKeyDown={(e) => onKeyDown(e, id)}
      onFocus={(e) => onFocusChange?.(id, true, e)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusChange?.(id, false, e);
      }}
    >
      {body.reply && (
        <button type="button" className="msg-reply" onClick={() => onReplyClick?.(id)} tabIndex={-1}>
          <Avatar name={body.reply.author} src={replyAuthorImage} size={16} decorative />
          <span className="msg-reply-author">{body.reply.author}</span>
          <span className="msg-reply-text">{body.reply.text}</span>
        </button>
      )}
      {head ? (
        <>
          <Avatar name={authorName} src={authorImage} size={40} decorative className="msg-avatar" />
          <div className="msg-header">
            <span className="msg-author">{authorName}</span>
            {searchResult && <span className="msg-channel">in {channelLabel}</span>}
            <Time createdAt={msg.createdAt} full={searchResult} className="msg-time" />
          </div>
        </>
      ) : (
        <>
          {/* Follow-ups still say who wrote them, to a screen reader. */}
          <span className="msg-follow-author">{authorName}</span>
          <Time createdAt={msg.createdAt} full={false} className="msg-gutter-time" />
        </>
      )}
      {editing && onSaveEdit && onCancelEdit ? (
        <MessageEditor initialText={msg.content ?? ""} onSave={(text) => onSaveEdit(id, text)} onCancel={onCancelEdit} />
      ) : msg.forward ? (
        // A forward shows its snapshot (`body` is the snapshot's), with its own files and embeds.
        <ForwardFrame
          forward={msg.forward}
          body={body}
          compact={searchResult}
          serverPreviews={serverPreviews}
          nameOf={nameOf}
          forwarder={authorName}
          messageId={id}
          trailing={pinMark}
        />
      ) : msg.poll && !searchResult ? (
        // Polls: the card shows the question.
        <PollCard messageId={id} poll={msg.poll} questionHtml={body.html} own={own} selfId={selfId} nameOf={nameOf} trailing={pinMark} />
      ) : body.sticker ? (
        <>
          <StickerMessage id={body.sticker} compact={searchResult} dm={dm} />
          {pinMark}
        </>
      ) : (
        <div className="msg-body" data-emoji-only={body.emojiOnly || undefined} data-link-only={body.linkOnly || undefined}>
          {msg.poll && <PollMark />}
          <span ref={showText} dangerouslySetInnerHTML={html} />
          {msg.editedAt && (
            <Tooltip content={`Edited ${formatFullDate(msg.editedAt)}`}>
              <span className="msg-edited" tabIndex={-1}>(edited)</span>
            </Tooltip>
          )}
          {pinMark}
        </div>
      )}
      {/* Search results show photos as small thumbnails. */}
      {!msg.forward && !!msg.attachments?.length && <MessageAttachments attachments={msg.attachments} compact={searchResult} />}
      {!msg.forward && !msg.poll && (body.urls.length > 0 || !!msg.embeds?.length) && (
        <MessageEmbeds
          links={body.urls}
          embeds={visibleEmbeds(msg.embeds, body)}
          serverPreviews={serverPreviews}
          suppressed={msg.suppressEmbeds}
          compact={searchResult}
          dm={dm}
          onRemove={own && !searchResult && onRemoveEmbeds ? (skip) => onRemoveEmbeds(id, skip) : undefined}
        />
      )}
      {!!reactions?.length && glide.showChips && nameOf && onToggleReaction && (
        <Reactions
          reactions={reactions}
          customEmojis={customEmojis}
          selfId={selfId}
          nameOf={nameOf}
          onToggle={(emoji, reacted) => onToggleReaction(id, emoji, reacted)}
          onAdd={searchResult || !onAddReaction ? undefined : (el) => onAddReaction(id, el)}
        />
      )}
      {msg.thread && onOpenThread && !searchResult && <ThreadLine thread={msg.thread} starterContent={msg.content ?? ""} onOpen={onOpenThread} />}
      {nudge && !msg.thread && onContinueInThread && !searchResult && <ThreadNudge onStart={() => onContinueInThread(id)} />}
      {toolbar}
    </div>
  );
});
