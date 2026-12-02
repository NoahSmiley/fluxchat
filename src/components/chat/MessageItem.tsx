import { lazy, Suspense, useState, type RefObject } from "react";
import { Pencil, Trash2 } from "lucide-react";
import type { CustomEmoji, MemberWithUser, Message } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { avatarColor, ringClass, ringGradientStyle } from "@/lib/avatarColor.js";
import { renderEmoji } from "@/lib/emoji.js";
import { relativeTime } from "@/lib/relativeTime.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { twemojifyKeepingCaret } from "@/lib/contentEditable.js";
import { MessageAttachments } from "./MessageAttachments.js";
import { LinkEmbed } from "./LinkEmbed.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

const MAX_EMBEDS = 3;

export interface RenderedMessage {
  html: string;
  emojiOnly: boolean;
  urls: string[];
  mentionsMe: boolean;
}

interface MessageItemProps {
  msg: Message;
  rendered: RenderedMessage;
  senderName: string;
  sender: MemberWithUser | undefined;
  reactions: ReactionGroup[];
  customEmojis: CustomEmoji[];
  /** Set for search results, which can come from any channel. */
  channelLabel: string | null;
  selfId: string | undefined;
  isEditing: boolean;
  isPickerOpen: boolean;
  editDivRef: RefObject<HTMLDivElement | null>;
  onContextMenu: (e: React.MouseEvent) => void;
  onStartEditing: () => void;
  onCancelEditing: () => void;
  onSubmitEdit: () => void;
  onDelete: () => void;
  onTogglePicker: () => void;
  onPickReaction: (emoji: string) => void;
  onClosePicker: () => void;
  onToggleReaction: (emoji: string, hasReacted: boolean) => void;
  onReactionHover: (e: React.MouseEvent, group: ReactionGroup) => void;
  onReactionLeave: () => void;
}

function Avatar({ name, sender }: { name: string; sender: MemberWithUser | undefined }) {
  const [imageFailed, setImageFailed] = useState(false);
  const color = avatarColor(name);
  return (
    <div
      className={`message-avatar-ring ${ringClass(sender?.ringStyle, sender?.ringSpin, sender?.role ?? "member", false, sender?.ringPatternSeed)}`}
      style={{ "--ring-color": color, ...ringGradientStyle(sender?.ringPatternSeed, sender?.ringStyle) } as React.CSSProperties}
    >
      <div className="message-avatar">
        {sender?.image && !imageFailed ? (
          <img src={sender.image} alt={name} className="avatar-img" onError={() => setImageFailed(true)} />
        ) : (
          <div className="avatar-fallback" style={{ background: color }}>{name.charAt(0).toUpperCase()}</div>
        )}
      </div>
    </div>
  );
}

function EditForm({ editDivRef, onSubmit, onCancel }: {
  editDivRef: RefObject<HTMLDivElement | null>;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="message-edit-form">
      <div
        ref={editDivRef}
        contentEditable
        suppressContentEditableWarning
        className="message-edit-input"
        onInput={(e) => twemojifyKeepingCaret(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSubmit();
          }
          if (e.key === "Escape") onCancel();
        }}
        onPaste={(e) => {
          e.preventDefault();
          document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
          twemojifyKeepingCaret(e.currentTarget);
        }}
      />
      <div className="message-edit-actions">
        <button className="btn-small" onClick={onCancel}>Cancel</button>
        <button className="btn-small btn-primary" onClick={onSubmit}>Save</button>
      </div>
    </div>
  );
}

export function MessageItem({
  msg, rendered, senderName, sender, reactions, customEmojis, channelLabel, selfId, isEditing, isPickerOpen,
  editDivRef, onContextMenu, onStartEditing, onCancelEditing, onSubmitEdit, onDelete, onTogglePicker,
  onPickReaction, onClosePicker, onToggleReaction, onReactionHover, onReactionLeave,
}: MessageItemProps) {
  const isOwn = msg.senderId === selfId;

  return (
    <div className={`message ${isOwn ? "own" : ""} ${rendered.mentionsMe ? "mentioned" : ""}`} onContextMenu={onContextMenu}>
      <Avatar name={senderName} sender={sender} />
      <div className="message-content">
        <div className="message-header">
          <span className="message-sender">{senderName}</span>
          {channelLabel !== null && <span className="search-result-channel">#{channelLabel}</span>}
          <span className="message-time" title={new Date(msg.createdAt).toLocaleString()}>{relativeTime(msg.createdAt)}</span>
        </div>
        <div className="message-body">
          {isEditing ? (
            <EditForm editDivRef={editDivRef} onSubmit={onSubmitEdit} onCancel={onCancelEditing} />
          ) : (
            <>
              <span className={rendered.emojiOnly ? "big-emoji" : undefined} dangerouslySetInnerHTML={{ __html: rendered.html }} />
              {msg.editedAt && <span className="message-edited">(edited)</span>}
            </>
          )}
        </div>

        {msg.attachments && msg.attachments.length > 0 && <MessageAttachments attachments={msg.attachments} />}

        {rendered.urls.length > 0 && (
          <div className="message-embeds">
            {rendered.urls.slice(0, MAX_EMBEDS).map((url) => <LinkEmbed key={url} url={url} />)}
          </div>
        )}

        {reactions.length > 0 && (
          <div className="message-reactions">
            {reactions.map((group) => {
              const hasReacted = !!selfId && group.userIds.includes(selfId);
              return (
                <button
                  key={group.emoji}
                  className={`reaction-chip ${hasReacted ? "own" : ""}`}
                  onClick={() => onToggleReaction(group.emoji, hasReacted)}
                  onMouseEnter={(e) => onReactionHover(e, group)}
                  onMouseLeave={onReactionLeave}
                >
                  <span dangerouslySetInnerHTML={{ __html: renderEmoji(group.emoji, customEmojis, API_BASE) }} /> {group.userIds.length}
                </button>
              );
            })}
          </div>
        )}

        <div className="message-actions">
          {isOwn && (
            <>
              <button className="reaction-add-btn edit-btn" onClick={onStartEditing} title="Edit message">
                <Pencil size={12} />
              </button>
              <button className="reaction-add-btn delete-btn" onClick={onDelete} title="Delete message">
                <Trash2 size={12} />
              </button>
            </>
          )}
          <div className="reaction-picker-anchor">
            <button className="reaction-add-btn" onClick={(e) => { e.stopPropagation(); onTogglePicker(); }}>+</button>
            {isPickerOpen && (
              <Suspense fallback={null}>
                <EmojiPicker placement="auto" onSelect={onPickReaction} onClose={onClosePicker} />
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
