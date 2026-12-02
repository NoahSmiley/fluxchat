import { useState, useRef, useEffect, useMemo, useCallback, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Message } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { extractUrls, getEmojiLabel, isEmojiOnly, renderEmoji, renderMessageContent } from "@/lib/emoji.js";
import { isUserMentioned } from "@/lib/mention.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { getDivPlainText, setEditableText } from "@/lib/contentEditable.js";
import ContextMenu, { type ContextMenuEntry } from "@/components/ContextMenu.js";
import { MessageItem, type RenderedMessage } from "./MessageItem.js";
import { TypingIndicator } from "./TypingIndicator.js";

const DELETE_PREVIEW_LENGTH = 80;

interface Tooltip {
  x: number;
  y: number;
}

interface EmojiTooltip extends Tooltip {
  src: string;
  label: string;
  subtitle: string;
}

interface ReactionTooltip extends Tooltip {
  emojiHtml: string;
  label: string;
  users: string[];
}

interface MessageMenu extends Tooltip {
  message: Message;
  link: string | null;
  imageSrc: string | null;
}

function formatReactors(users: string[]): string {
  if (users.length <= 1) return users[0] ?? "";
  if (users.length === 2) return `${users[0]} and ${users[1]}`;
  const rest = users.length - 2;
  return `${users[0]}, ${users[1]}, and ${rest} other${rest === 1 ? "" : "s"}`;
}

/** Anchor point (top center) for a tooltip over `el`. */
function anchorOf(el: Element): Tooltip {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top };
}

/** Hover info for an emoji <img> inside a message, or null for anything else. */
function emojiTooltipFor(target: EventTarget): EmojiTooltip | null {
  if (!(target instanceof HTMLImageElement)) return null;
  if (target.classList.contains("custom-emoji")) {
    return { ...anchorOf(target), src: target.src, label: target.alt, subtitle: `${target.dataset.uploader ?? "Unknown"}'s emoji` };
  }
  if (target.classList.contains("emoji")) {
    return { ...anchorOf(target), src: target.src, label: target.dataset.emojiId ?? target.alt, subtitle: "standard emoji" };
  }
  return null;
}

function messageMenuItems(menu: MessageMenu, isOwn: boolean, actions: {
  edit: () => void;
  react: () => void;
  close: () => void;
}): ContextMenuEntry[] {
  const { content } = menu.message;
  const then = (fn: () => void) => () => { fn(); actions.close(); };
  const items: ContextMenuEntry[] = [];
  if (isOwn) items.push({ label: "Edit message", onClick: then(actions.edit) });
  items.push({ label: "Add reaction", onClick: then(actions.react) });
  if (content.trim()) items.push({ label: "Copy text", onClick: then(() => navigator.clipboard.writeText(content)) });
  if (menu.link) {
    const link = menu.link;
    items.push(
      { type: "separator" },
      { label: "Open link", onClick: then(() => window.open(link, "_blank")) },
      { label: "Copy link", onClick: then(() => navigator.clipboard.writeText(link)) },
    );
  }
  if (menu.imageSrc) {
    const src = menu.imageSrc;
    items.push(
      { type: "separator" },
      { label: "Open image", onClick: then(() => window.open(src, "_blank")) },
      {
        label: "Save image",
        onClick: then(() => {
          const a = document.createElement("a");
          a.href = src;
          a.download = "";
          a.click();
        }),
      },
    );
  }
  return items;
}

function DeleteMessageDialog({ content, onCancel, onConfirm }: { content: string; onCancel: () => void; onConfirm: () => void }) {
  const preview = content.length > DELETE_PREVIEW_LENGTH ? content.slice(0, DELETE_PREVIEW_LENGTH) + "…" : content;
  return createPortal(
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal confirm-delete-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Delete Message</h3>
        {preview && <p className="confirm-delete-preview">"{preview}"</p>}
        <p className="confirm-delete-desc">This cannot be undone.</p>
        <div className="modal-actions">
          <button className="btn-small" onClick={onCancel}>Cancel</button>
          <button className="btn-small btn-danger" onClick={onConfirm}>Delete</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function MessageList() {
  const {
    messages, searchResults, members, channels, reactions, customEmojis, activeServerId,
    hasMoreMessages, loadingMessages, loadMoreMessages, addReaction, removeReaction, editMessage, deleteMessage, uploadFile,
  } = useChatStore(useShallow((s) => ({
    messages: s.messages, searchResults: s.searchResults, members: s.members, channels: s.channels,
    reactions: s.reactions, customEmojis: s.customEmojis, activeServerId: s.activeServerId,
    hasMoreMessages: s.hasMoreMessages, loadingMessages: s.loadingMessages, loadMoreMessages: s.loadMoreMessages,
    addReaction: s.addReaction, removeReaction: s.removeReaction, editMessage: s.editMessage,
    deleteMessage: s.deleteMessage, uploadFile: s.uploadFile,
  })));
  const self = useAuthStore((s) => s.user);
  const highlightOwnMessages = useUIStore((s) => s.highlightOwnMessages);

  const [pickerMessageId, setPickerMessageId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [deleting, setDeleting] = useState<Message | null>(null);
  const [emojiTooltip, setEmojiTooltip] = useState<EmojiTooltip | null>(null);
  const [reactionTooltip, setReactionTooltip] = useState<ReactionTooltip | null>(null);
  const [menu, setMenu] = useState<MessageMenu | null>(null);
  const [dragging, setDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const editDivRef = useRef<HTMLDivElement>(null);

  // Stable so the open picker doesn't re-register its outside-click listener on every render.
  const closePicker = useCallback(() => setPickerMessageId(null), []);

  const displayMessages = searchResults ?? messages;
  const membersById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const channelNames = useMemo(() => new Map(channels.map((c) => [c.id, c.name])), [channels]);
  const selfUsername = self?.username;

  // Rendering (twemoji, regexes) is the expensive part; keep it out of keystroke re-renders.
  const rendered = useMemo(() => new Map(displayMessages.map((msg): [string, RenderedMessage] => [msg.id, {
    html: renderMessageContent(msg.content, customEmojis, API_BASE, memberNames),
    emojiOnly: isEmojiOnly(msg.content, customEmojis),
    urls: extractUrls(msg.content),
    mentionsMe: !!selfUsername && isUserMentioned(msg.content, selfUsername),
  }])), [displayMessages, customEmojis, memberNames, selfUsername]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    const div = editDivRef.current;
    if (!editing || !div) return;
    setEditableText(div, editing.text);
    div.focus();
  }, [editing]);

  function displayName(userId: string): string {
    return membersById.get(userId)?.username ?? (userId === self?.id ? self.username : userId.slice(0, 8));
  }

  function submitEdit(messageId: string) {
    const text = editDivRef.current ? getDivPlainText(editDivRef.current).trim() : "";
    if (text) editMessage(messageId, text);
    setEditing(null);
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    for (const file of Array.from(e.dataTransfer.files)) uploadFile(file);
  }

  function hideTooltips() {
    setEmojiTooltip(null);
    setReactionTooltip(null);
  }

  return (
    <>
      <div
        className={`messages-container ${highlightOwnMessages ? "highlight-own" : ""} ${dragging ? "drag-active" : ""}`}
        ref={containerRef}
        onScroll={() => {
          if (containerRef.current?.scrollTop === 0 && hasMoreMessages && !loadingMessages) loadMoreMessages();
        }}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={(e) => { e.preventDefault(); setDragging(false); }}
        onDrop={handleDrop}
        onMouseOver={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest(".emoji-picker-panel, .reaction-chip")) return;
          setEmojiTooltip(emojiTooltipFor(target));
        }}
        onMouseLeave={hideTooltips}
      >
        {dragging && <div className="drag-overlay">Drop files to upload</div>}
        {loadingMessages && <div className="loading-messages">Loading...</div>}

        {displayMessages.map((msg) => (
          <MessageItem
            key={msg.id}
            msg={msg}
            rendered={rendered.get(msg.id)!}
            senderName={displayName(msg.senderId)}
            sender={membersById.get(msg.senderId)}
            reactions={reactions[msg.id] ?? []}
            customEmojis={customEmojis}
            channelLabel={searchResults ? (channelNames.get(msg.channelId) ?? "unknown") : null}
            selfId={self?.id}
            isEditing={editing?.id === msg.id}
            isPickerOpen={pickerMessageId === msg.id && !!activeServerId}
            editDivRef={editDivRef}
            onContextMenu={(e) => {
              e.preventDefault();
              const target = e.target as HTMLElement;
              const isMessageImage = target instanceof HTMLImageElement
                && !target.classList.contains("emoji") && !target.classList.contains("custom-emoji");
              setMenu({
                x: e.clientX,
                y: e.clientY,
                message: msg,
                link: target.closest("a")?.href ?? null,
                imageSrc: isMessageImage ? target.src : null,
              });
            }}
            onStartEditing={() => setEditing({ id: msg.id, text: msg.content })}
            onCancelEditing={() => setEditing(null)}
            onSubmitEdit={() => submitEdit(msg.id)}
            onDelete={() => setDeleting(msg)}
            onTogglePicker={() => setPickerMessageId(pickerMessageId === msg.id ? null : msg.id)}
            onPickReaction={(emoji) => {
              addReaction(msg.id, emoji);
              setPickerMessageId(null);
            }}
            onClosePicker={closePicker}
            onToggleReaction={(emoji, hasReacted) => (hasReacted ? removeReaction(msg.id, emoji) : addReaction(msg.id, emoji))}
            onReactionHover={(e, group: ReactionGroup) => setReactionTooltip({
              ...anchorOf(e.currentTarget),
              emojiHtml: renderEmoji(group.emoji, customEmojis, API_BASE),
              label: getEmojiLabel(group.emoji),
              users: group.userIds.map(displayName),
            })}
            onReactionLeave={() => setReactionTooltip(null)}
          />
        ))}

        <div ref={endRef} />
      </div>

      <TypingIndicator />

      {emojiTooltip && (
        <div className="emoji-msg-tooltip" style={{ left: emojiTooltip.x, top: emojiTooltip.y - 8 }}>
          <img src={emojiTooltip.src} alt={emojiTooltip.label} className="emoji-msg-tooltip-img" />
          <div className="emoji-msg-tooltip-label">{emojiTooltip.label}</div>
          <div className="emoji-msg-tooltip-sub">{emojiTooltip.subtitle}</div>
        </div>
      )}

      {reactionTooltip && (
        <div className="reaction-tooltip" style={{ left: reactionTooltip.x, top: reactionTooltip.y - 8 }}>
          <span className="reaction-tooltip-emoji" dangerouslySetInnerHTML={{ __html: reactionTooltip.emojiHtml }} />
          <div>
            <div className="reaction-tooltip-label">{reactionTooltip.label}</div>
            <div className="reaction-tooltip-users">reacted by {formatReactors(reactionTooltip.users)}</div>
          </div>
        </div>
      )}

      {deleting && (
        <DeleteMessageDialog
          content={deleting.content}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            deleteMessage(deleting.id);
            setDeleting(null);
          }}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={messageMenuItems(menu, menu.message.senderId === self?.id, {
            edit: () => setEditing({ id: menu.message.id, text: menu.message.content }),
            react: () => setPickerMessageId(menu.message.id),
            close: () => setMenu(null),
          })}
        />
      )}
    </>
  );
}
