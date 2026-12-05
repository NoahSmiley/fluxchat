import { memo, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { CustomEmoji, Message } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { MessageRow } from "./MessageRow.js";
import { MessageEditor } from "./MessageEditor.js";
import { MessageAttachments } from "./MessageAttachments.js";
import { MessageEmbeds } from "./embeds/MessageEmbeds.js";
import { Reactions } from "./Reactions.js";
import type { RenderedMessage } from "./renderMessage.js";

/** For messages without reactions: one array, so rows memoized on it stay put. */
export const NO_REACTIONS: ReactionGroup[] = [];

export interface ChannelMessageProps {
  message: Message;
  body: RenderedMessage;
  head: boolean;
  authorName: string;
  authorImage: string | null | undefined;
  replyAuthorImage: string | null | undefined;
  own: boolean;
  /** Search results: no reacting or removing embeds, and the channel it came from. */
  searching: boolean;
  channelLabel: string | null;
  active: boolean;
  flash: boolean;
  fresh: boolean;
  focusTarget: boolean;
  editing: boolean;
  reactions: ReactionGroup[];
  customEmojis: CustomEmoji[];
  selfId: string | undefined;
  nameOf: (userId: string) => string;
  /** Only on the hovered (or active) row. */
  toolbar: ReactNode | undefined;
  onHover: (id: string | null) => void;
  onContextMenu: (e: MouseEvent<HTMLDivElement>, id: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>, id: string) => void;
  onFocusChange: (id: string, focused: boolean, e: FocusEvent<HTMLDivElement>) => void;
  onReplyClick: (id: string) => void;
  onToggleReaction: (id: string, emoji: string, reacted: boolean) => void;
  onAddReaction: (id: string, anchor: HTMLElement) => void;
  onRemoveEmbeds: (id: string, skipConfirm: boolean) => void;
  onSaveEdit: (id: string, text: string) => void;
  onCancelEdit: () => void;
}

/**
 * One message of a channel's list. Every prop is a value or a callback that stays the same while
 * the message does, so hovering, a new message arriving or older ones loading re-render only the
 * rows they change, not the whole list (MessageList passes stable callbacks for that).
 */
export const ChannelMessage = memo(function ChannelMessage({
  message: msg, body, head, authorName, authorImage, replyAuthorImage, own, searching, channelLabel, active, flash, fresh,
  focusTarget, editing, reactions, customEmojis, selfId, nameOf, toolbar, onHover, onContextMenu, onKeyDown, onFocusChange,
  onReplyClick, onToggleReaction, onAddReaction, onRemoveEmbeds, onSaveEdit, onCancelEdit,
}: ChannelMessageProps) {
  const hasBody = !!msg.content.trim() || !!body.reply;
  return (
    <MessageRow
      id={msg.id}
      head={head}
      authorName={authorName}
      authorImage={authorImage}
      createdAt={msg.createdAt}
      editedAt={msg.editedAt}
      html={hasBody ? body.html : ""}
      emojiOnly={body.emojiOnly}
      linkOnly={body.linkOnly}
      reply={body.reply}
      replyAuthorImage={replyAuthorImage}
      mentionsMe={body.mentionsMe}
      own={own}
      channelLabel={channelLabel}
      active={active}
      flash={flash}
      fresh={fresh}
      focusTarget={focusTarget}
      editor={editing ? (
        <MessageEditor initialText={msg.content} onSave={(text) => onSaveEdit(msg.id, text)} onCancel={onCancelEdit} />
      ) : undefined}
      extras={(
        <>
          {msg.attachments && msg.attachments.length > 0 && <MessageAttachments attachments={msg.attachments} />}
          {(body.urls.length > 0 || !!msg.embeds?.length) && (
            <MessageEmbeds
              links={body.urls}
              embeds={msg.embeds}
              suppressed={msg.suppressEmbeds}
              onRemove={own && !searching ? (skip) => onRemoveEmbeds(msg.id, skip) : undefined}
            />
          )}
          {reactions.length > 0 && (
            <Reactions
              reactions={reactions}
              customEmojis={customEmojis}
              selfId={selfId}
              nameOf={nameOf}
              onToggle={(emoji, reacted) => onToggleReaction(msg.id, emoji, reacted)}
              onAdd={searching ? undefined : (el) => onAddReaction(msg.id, el)}
            />
          )}
        </>
      )}
      toolbar={toolbar}
      onHover={onHover}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onFocusChange={onFocusChange}
      onReplyClick={onReplyClick}
    />
  );
});
