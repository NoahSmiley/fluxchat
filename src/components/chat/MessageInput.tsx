import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Paperclip, Smile, X } from "lucide-react";
import type { MemberWithUser } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { avatarColor } from "@/lib/avatarColor.js";
import { gateway } from "@/lib/ws.js";
import {
  getCharOffset,
  getDivPlainText,
  getTextBeforeCursor,
  setCursorAtOffset,
  setEditableText,
  twemojifyKeepingCaret,
} from "@/lib/contentEditable.js";
import { ContextMenu } from "@/components/ui/index.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

const TYPING_IDLE_MS = 3_000;
const MAX_USER_SUGGESTIONS = 8;
const MENTION_QUERY_RE = /@([a-zA-Z0-9_-]*)$/;

type MentionOption =
  | { kind: "special"; name: "everyone" | "here"; description: string }
  | { kind: "user"; member: MemberWithUser };

const SPECIAL_MENTIONS: Extract<MentionOption, { kind: "special" }>[] = [
  { kind: "special", name: "everyone", description: "Notify all members" },
  { kind: "special", name: "here", description: "Notify online members" },
];

const STATUS_LABELS: Record<string, string> = { offline: "Offline", idle: "Idle", dnd: "DND" };

function mentionName(option: MentionOption) {
  return option.kind === "special" ? option.name : option.member.username;
}

function MentionSuggestions({ options, selectedIndex, onPick }: {
  options: MentionOption[];
  selectedIndex: number;
  onPick: (name: string) => void;
}) {
  const { onlineUsers, userStatuses } = useChatStore(useShallow((s) => ({ onlineUsers: s.onlineUsers, userStatuses: s.userStatuses })));
  return (
    <div className="mention-autocomplete">
      {options.map((option, i) => {
        const name = mentionName(option);
        // mousedown + preventDefault keeps the caret in the input.
        const pick = (e: React.MouseEvent) => { e.preventDefault(); onPick(name); };
        const className = `mention-option ${i === selectedIndex ? "selected" : ""}`;
        if (option.kind === "special") {
          return (
            <button key={name} className={className} onMouseDown={pick}>
              <div className="mention-avatar-wrapper"><span className="mention-avatar mention-avatar-fallback mention-special-icon">@</span></div>
              <span className="mention-username">@{name}</span>
              <span className="mention-offline-label">{option.description}</span>
            </button>
          );
        }
        const { member } = option;
        const status = userStatuses[member.userId] ?? (onlineUsers.has(member.userId) ? "online" : "offline");
        return (
          <button key={member.userId} className={className} onMouseDown={pick}>
            <div className="mention-avatar-wrapper">
              {member.image
                ? <img src={member.image} alt={name} className="mention-avatar" />
                : <span className="mention-avatar mention-avatar-fallback" style={{ background: avatarColor(name) }}>{name.charAt(0).toUpperCase()}</span>}
              <span className={`mention-status-dot ${status}`} />
            </div>
            <span className="mention-username">{name}</span>
            {STATUS_LABELS[status] && <span className="mention-offline-label">{STATUS_LABELS[status]}</span>}
          </button>
        );
      })}
    </div>
  );
}

function PendingAttachments() {
  const { pendingAttachments, uploadProgress, removePendingAttachment } = useChatStore(useShallow((s) => ({
    pendingAttachments: s.pendingAttachments, uploadProgress: s.uploadProgress, removePendingAttachment: s.removePendingAttachment,
  })));
  const uploading = Object.entries(uploadProgress).filter(([name]) => !pendingAttachments.some((a) => a.filename === name));
  if (pendingAttachments.length === 0 && Object.keys(uploadProgress).length === 0) return null;

  return (
    <div className="pending-attachments">
      {pendingAttachments.map((att) => (
        <div key={att.id} className="pending-attachment">
          <span className="pending-attachment-name">{att.filename}</span>
          <button className="pending-attachment-remove" onClick={() => removePendingAttachment(att.id)}><X size={12} /></button>
        </div>
      ))}
      {uploading.map(([name, pct]) => (
        <div key={name} className="pending-attachment uploading">
          <span className="pending-attachment-name">{name}</span>
          <div className="upload-progress"><div className="upload-progress-bar" style={{ width: `${pct}%` }} /></div>
        </div>
      ))}
    </div>
  );
}

export function MessageInput() {
  const { activeServerId, activeChannelId, members, hasAttachments, sendMessage, uploadFile } = useChatStore(useShallow((s) => ({
    activeServerId: s.activeServerId, activeChannelId: s.activeChannelId, members: s.members,
    hasAttachments: s.pendingAttachments.length > 0, sendMessage: s.sendMessage, uploadFile: s.uploadFile,
  })));
  const selfId = useAuthStore((s) => s.user?.id);
  const { spellcheck, setSpellcheck, showSendButton, setShowSendButton } = useUIStore(useShallow((s) => ({
    spellcheck: s.spellcheck, setSpellcheck: s.setSpellcheck, showSendButton: s.showSendButton, setShowSendButton: s.setShowSendButton,
  })));

  const inputRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef("");
  /** Caret position saved on blur, so emoji picked from the picker land where the user left off. */
  const caretRef = useRef(0);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hasText, setHasText] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const closeEmojiPicker = useCallback(() => setEmojiOpen(false), []);

  useEffect(() => {
    if (inputRef.current) inputRef.current.innerHTML = "";
    textRef.current = "";
    setHasText(false);
  }, [activeChannelId]);

  const mentionOptions = useMemo((): MentionOption[] => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const users = members
      .filter((m) => m.userId !== selfId && m.username.toLowerCase().includes(q))
      .slice(0, MAX_USER_SUGGESTIONS)
      .map((member): MentionOption => ({ kind: "user", member }));
    return [...SPECIAL_MENTIONS.filter((s) => s.name.startsWith(q)), ...users];
  }, [mentionQuery, members, selfId]);

  function stopTyping() {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    if (activeChannelId) gateway.send({ type: "typing_stop", channelId: activeChannelId });
  }

  function syncText(text: string) {
    textRef.current = text;
    setHasText(text.trim().length > 0);
  }

  function handleTextChange() {
    const div = inputRef.current;
    if (!div) return;
    const text = getDivPlainText(div);
    syncText(text);

    const query = getTextBeforeCursor(div).match(MENTION_QUERY_RE)?.[1];
    setMentionQuery(query ?? null);
    setMentionIndex(0);

    if (activeChannelId && text.trim()) {
      gateway.send({ type: "typing_start", channelId: activeChannelId });
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(stopTyping, TYPING_IDLE_MS);
    }
  }

  function submit() {
    if (!textRef.current.trim() && !hasAttachments) return;
    sendMessage(textRef.current);
    if (inputRef.current) inputRef.current.innerHTML = "";
    syncText("");
    setMentionQuery(null);
    stopTyping();
  }

  function uploadFiles(files: FileList) {
    for (const file of Array.from(files)) uploadFile(file);
  }

  function insertAtCaret(text: string) {
    const div = inputRef.current;
    if (!div) return;
    div.focus();
    setCursorAtOffset(div, caretRef.current);
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && div.contains(selection.anchorNode)) {
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      div.innerText = getDivPlainText(div) + text;
    }
    twemojifyKeepingCaret(div);
    syncText(getDivPlainText(div));
  }

  function completeMention(name: string) {
    const div = inputRef.current;
    if (!div) return;
    const before = getTextBeforeCursor(div);
    const at = before.lastIndexOf("@");
    if (at === -1) return;
    const text = getDivPlainText(div);
    const completed = `${text.slice(0, at)}@${name} ${text.slice(before.length)}`;
    setEditableText(div, completed, at + name.length + 2);
    syncText(completed);
    setMentionQuery(null);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (mentionOptions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => Math.min(i + 1, mentionOptions.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        completeMention(mentionName(mentionOptions[Math.min(mentionIndex, mentionOptions.length - 1)]));
        return;
      }
      if (e.key === "Escape") {
        setMentionQuery(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLDivElement>) {
    e.preventDefault();
    if (e.clipboardData.files.length > 0) return uploadFiles(e.clipboardData.files);
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
    twemojifyKeepingCaret(e.currentTarget);
    handleTextChange();
  }

  async function pasteFromMenu() {
    setMenu(null);
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      inputRef.current?.focus();
      document.execCommand("insertText", false, text);
    } catch {
      // Clipboard access was denied.
    }
  }

  return (
    <>
      <div className="message-input-wrapper">
        {mentionOptions.length > 0 && <MentionSuggestions options={mentionOptions} selectedIndex={mentionIndex} onPick={completeMention} />}
        <PendingAttachments />
        <form className="message-input-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <button type="button" className="btn-attach" onClick={() => fileInputRef.current?.click()} title="Attach file">
            <Paperclip size={18} />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="file-input-hidden"
            onChange={(e) => {
              if (e.target.files) uploadFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <div
            ref={inputRef}
            contentEditable
            suppressContentEditableWarning
            spellCheck={spellcheck}
            className="message-input"
            data-testid="message-input"
            data-placeholder="Type a message..."
            onInput={(e) => {
              twemojifyKeepingCaret(e.currentTarget);
              handleTextChange();
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY });
            }}
            onBlur={(e) => {
              const selection = window.getSelection();
              if (selection && selection.rangeCount > 0 && e.currentTarget.contains(selection.anchorNode)) {
                caretRef.current = getCharOffset(e.currentTarget, selection.getRangeAt(0));
              }
            }}
            autoFocus
          />
          <button type="button" className="btn-attach" onClick={() => setEmojiOpen((open) => !open)} title="Emoji">
            <Smile size={18} />
          </button>
          {emojiOpen && activeServerId && (
            <Suspense fallback={null}>
              <EmojiPicker
                placement="auto"
                onSelect={(emoji) => {
                  insertAtCaret(emoji);
                  setEmojiOpen(false);
                }}
                onClose={closeEmojiPicker}
              />
            </Suspense>
          )}
          {showSendButton && (
            <button type="submit" className="btn-send" disabled={!hasText && !hasAttachments}>Send</button>
          )}
        </form>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Paste", onClick: pasteFromMenu },
            { type: "separator" },
            { label: "Spellcheck", checked: spellcheck, onClick: () => setSpellcheck(!spellcheck), keepOpen: true },
            { label: "Show send button", checked: showSendButton, onClick: () => setShowSendButton(!showSendButton), keepOpen: true },
          ]}
        />
      )}
    </>
  );
}
