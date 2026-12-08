import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { AtSign, ChartBarBig, ClipboardPaste, Paperclip, Plus, SendHorizontal, Smile, X } from "lucide-react";
import type { Gif, PresenceStatus } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { gateway } from "@/lib/ws.js";
import { Avatar, Button, ContextMenu, DropdownMenu, IconButton, Popover, isMac, type AvatarStatus } from "@/components/ui/index.js";
import {
  getCharOffset, getDivPlainText, getTextBeforeCursor, insertLineBreak, setCursorAtOffset, setEditableText, twemojifyKeepingCaret,
} from "@/lib/contentEditable.js";
import { EmojiSprite } from "@/components/EmojiGrid.js";
import EmojiPicker from "@/components/EmojiPicker.js";
import type { PickerTab } from "@/components/picker/PickerTabs.js";
import { stickerToken } from "@/lib/stickers.js";
import { shareGif } from "@/lib/api/index.js";
import { sentInDm, useGifStore } from "@/stores/gifs.js";
import { GifIcon } from "./gifs/GifIcon.js";
import { emojiSuggestions, findTrigger, type Trigger } from "./autocomplete.js";
import { SuggestionList, type Suggestion } from "./SuggestionList.js";
import { useChatUi } from "./chatUiStore.js";
import { composeReply, snippetOf } from "./renderMessage.js";
import { applyFormatShortcut } from "./formatting/composerShortcuts.js";
import { ThreadIcon } from "./threads/ThreadIcon.js";

const MAX_MEMBER_SUGGESTIONS = 8;
const SUGGESTION_WIDTH = 320;
const STATUS_LABELS: Partial<Record<PresenceStatus, string>> = { idle: "Idle", dnd: "Do not disturb", offline: "Offline", invisible: "Offline" };

export interface Mentionable {
  userId: string;
  username: string;
  image?: string | null;
}

/** Someone's presence as the mention list shows it; "offline" when the gateway hasn't said. */
function usePresence(userId: string): PresenceStatus {
  return useChatStore((s) => s.userStatuses[userId] ?? (s.onlineUsers.has(userId) ? "online" : "offline"));
}

/**
 * A suggested person's face with their presence dot, and the status on the right ("Idle",
 * "Offline"): each follows that one person's presence, and only while the list is open, so the
 * composer itself never renders for anyone's.
 */
function MentionAvatar({ person }: { person: Mentionable }) {
  const status = usePresence(person.userId);
  return <span className="suggest-avatar"><Avatar name={person.username} src={person.image} size={20} status={status as AvatarStatus} decorative /></span>;
}

function MentionStatus({ userId }: { userId: string }) {
  const label = STATUS_LABELS[usePresence(userId)];
  return label ?? null;
}

/** Drafts survive switching channels (this window only). */
const drafts = new Map<string, string>();

export interface ComposerProps {
  /** The conversation (a reply to one of its messages shows above the field); switching it saves the draft and loads that conversation's. */
  draftKey: string | null;
  placeholder: string;
  /** Send the text (with the quote of the message being replied to). Return false to keep the draft (the send failed). */
  onSend: (text: string) => boolean | void | Promise<boolean | void>;
  /** Attachments are waiting, so an empty message can still be sent. */
  hasAttachments?: boolean;
  /** Enables the attach button and pasting files. */
  onAttach?: (files: File[]) => void;
  /** Polls (channels only): the attach button becomes a "+" menu with Upload a file and Create poll. */
  onCreatePoll?: () => void;
  /** People to @mention. Omit to turn mentions off. */
  mentionables?: Mentionable[];
  /** The conversation's people, so a quote of a reply quotes only the reply (renderMessage's parseReply). */
  memberNames: Set<string>;
  onTyping?: () => void;
  onStopTyping?: () => void;
  /** ArrowUp in an empty composer: edit your last message. Return true if it did. */
  onEditLast?: () => boolean;
  /** Above the field, inside the composer, under the reply bar: upload chips. */
  top?: ReactNode;
  /** The line above the composer: who is typing. While the gateway is down it says so instead. */
  status?: ReactNode;
  /**
   * The picker's Stickers and GIFs tabs: a sticker or GIF goes out at once, on its own (the draft
   * stays), with the reply quote when replying. `where` it goes (a GIF sent in a channel is shared
   * with the provider first; one sent in a DM never is); `send` when it can't go as onSend sends
   * (a channel's onSend also takes the waiting uploads).
   */
  expressions?: { where: "channel" | "dm"; send?: (text: string) => boolean | void | Promise<boolean | void> };
  /**
   * A channel's composer: while replying, the reply bar offers Reply in thread, which hands what
   * you wrote (without the quote) to this. False keeps it here (there was nothing to move it to).
   */
  onReplyInThread?: (text: string) => boolean;
}

const gatewayDown = () => gateway.getStatus() === "down";

type Option = Suggestion & { value: string };

const SPECIAL: { special: "everyone" | "here"; description: string }[] = [
  { special: "everyone", description: "Everyone in the server" },
  { special: "here", description: "Everyone online" },
];

/**
 * The message field: attach on the left; emoji and send inside on the right. The field grows with
 * its text; Enter sends, Shift+Enter starts a new line. Typing @ or :emoji opens suggestions above
 * the field, driven by the arrow keys while focus stays in the text.
 */
export function Composer({
  draftKey, placeholder, onSend, hasAttachments = false, onAttach, onCreatePoll, mentionables, memberNames, onTyping, onStopTyping, onEditLast, top, status,
  expressions, onReplyInThread,
}: ComposerProps) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const { spellcheck, showSendButton } = useUIStore(useShallow((s) => ({ spellcheck: s.spellcheck, showSendButton: s.showSendButton })));
  const { reply, replyPing, focusTick, focusKey } = useChatUi(useShallow((s) => ({
    reply: s.reply, replyPing: s.replyPing, focusTick: s.focusTick, focusKey: s.focusKey,
  })));
  // The stores' actions never change, so they are read where they're used.
  const { setSpellcheck, setShowSendButton } = useUIStore.getState();
  const { cancelReply, setReplyPing } = useChatUi.getState();
  const replying = reply?.channelId === draftKey ? reply : null;
  const listId = useId().replace(/:/g, "");
  const shellRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef("");
  /** Caret saved on blur, so emoji picked in the picker land where you left off. */
  const caretRef = useRef<number | null>(null);
  const [empty, setEmpty] = useState(true);
  /** What's being completed, and where its suggestions open: the composer's top edge. */
  const [trigger, setTrigger] = useState<{ trigger: Trigger; anchor: Pick<DOMRect, "left" | "top" | "right" | "bottom"> } | null>(null);
  const [active, setActive] = useState(0);
  const [picker, setPicker] = useState<{ anchor: HTMLElement; tab: PickerTab } | null>(null);
  // GIFs: members see them only while they are on; admins also while the server needs a key.
  const gifStatus = useGifStore((s) => s.status);
  const gifs = !!expressions && !!gifStatus && (gifStatus.enabled || !!gifStatus.keyMissing);
  useEffect(() => {
    if (expressions && !useGifStore.getState().status) void useGifStore.getState().loadStatus();
  }, [expressions]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  // Messages go out through the gateway: while it's down, a send keeps the draft and this says why.
  const reconnecting = useSyncExternalStore(gateway.onStatus, gatewayDown);

  const sync = useCallback((text: string) => {
    textRef.current = text;
    setEmpty(text.trim().length === 0);
  }, []);

  // Switching conversations: keep this draft, load the next one.
  const loadedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    if (loadedKey.current !== null) drafts.set(loadedKey.current, textRef.current);
    loadedKey.current = draftKey;
    const draft = (draftKey && drafts.get(draftKey)) || "";
    if (draft) setEditableText(field as HTMLDivElement, draft);
    else field.replaceChildren();
    sync(draft);
    setTrigger(null);
    // Opening a conversation puts the caret here, unless you're typing somewhere else.
    const focused = document.activeElement;
    const busy = focused instanceof HTMLElement && focused !== field
      && (focused.matches("input, textarea, select, [contenteditable='true']") || !!focused.closest("[role='dialog']"));
    if (!busy) {
      field.focus({ preventScroll: true });
      setCursorAtOffset(field, draft.length);
    }
  }, [draftKey, sync]);

  // Text handed here from another composer (Reply in thread): after this conversation's own draft,
  // on a new line, with the caret at its end.
  const handoff = useChatUi((s) => (s.handoff && s.handoff.key === draftKey ? s.handoff : null));
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!handoff || !field) return;
    const own = textRef.current.replace(/\s+$/, "");
    const next = own ? `${own}\n${handoff.text}` : handoff.text;
    setEditableText(field as HTMLDivElement, next);
    sync(next);
    field.focus({ preventScroll: true });
    setCursorAtOffset(field, next.length);
    useChatUi.getState().tookHandoff();
  }, [handoff, sync]);

  useEffect(() => {
    // Asked for another conversation's composer (an open thread's, or the channel's beside it).
    if (!focusTick || (focusKey !== null && focusKey !== draftKey)) return;
    const field = fieldRef.current;
    if (!field) return;
    field.focus();
    setCursorAtOffset(field, getDivPlainText(field).length);
    // Only when asked: switching conversations focuses the field on its own (above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTick]);

  // ── Suggestions ──

  const options = useMemo((): Option[] => {
    if (!trigger) return [];
    const { kind, query } = trigger.trigger;
    const q = query.toLowerCase();
    if (kind === "mention" && mentionables) {
      const special = SPECIAL.filter((s) => s.special.startsWith(q)).map((s): Option => ({
        key: s.special,
        value: `@${s.special}`,
        leading: <span className="suggest-icon"><AtSign /></span>,
        label: `@${s.special}`,
        hint: s.description,
      }));
      const people = mentionables
        .filter((m) => m.username.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.username.toLowerCase().startsWith(q)) - Number(!b.username.toLowerCase().startsWith(q)))
        .slice(0, MAX_MEMBER_SUGGESTIONS)
        .map((m): Option => ({
          key: m.userId,
          value: `@${m.username}`,
          leading: <MentionAvatar person={m} />,
          label: m.username,
          hint: <MentionStatus userId={m.userId} />,
        }));
      return [...people, ...special];
    }
    if (kind === "emoji") {
      return emojiSuggestions(query, customEmojis).map((cell): Option => ({
        key: cell.key,
        value: cell.value,
        leading: <EmojiSprite cell={cell} size={20} className="suggest-emoji" />,
        label: cell.name,
        hint: cell.shortcode,
      }));
    }
    return [];
  }, [trigger, mentionables, customEmojis]);
  const suggestionsOpen = options.length > 0;

  function readTrigger() {
    const field = fieldRef.current;
    const shell = shellRef.current;
    if (!field || !shell) return;
    const found = findTrigger(getTextBeforeCursor(field));
    if (!found || (found.kind === "mention" && !mentionables)) {
      setTrigger(null);
      return;
    }
    const rect = shell.getBoundingClientRect();
    setTrigger({ trigger: found, anchor: { left: rect.left, top: rect.top, right: rect.left + SUGGESTION_WIDTH, bottom: rect.top } });
    setActive(0);
  }

  function complete(index: number) {
    const field = fieldRef.current;
    const option = options[index];
    if (!field || !trigger || !option) return;
    const text = getDivPlainText(field);
    const caret = getTextBeforeCursor(field).length;
    const insert = `${option.value} `;
    const next = text.slice(0, trigger.trigger.start) + insert + text.slice(caret);
    setEditableText(field as HTMLDivElement, next, trigger.trigger.start + insert.length);
    sync(next);
    setTrigger(null);
  }

  // ── Editing ──

  function handleInput() {
    const field = fieldRef.current;
    if (!field) return;
    twemojifyKeepingCaret(field as HTMLDivElement);
    const text = getDivPlainText(field);
    sync(text);
    readTrigger();
    if (text.trim()) onTyping?.();
    else onStopTyping?.();
  }

  function insertAtCaret(value: string) {
    const field = fieldRef.current;
    if (!field) return;
    const text = getDivPlainText(field);
    const at = Math.min(caretRef.current ?? text.length, text.length);
    const next = text.slice(0, at) + value + text.slice(at);
    field.focus();
    setEditableText(field as HTMLDivElement, next, at + value.length);
    caretRef.current = at + value.length;
    sync(next);
  }

  /** A sticker, sent at once on its own, with the reply quote when replying; the draft stays. */
  async function sendExpression(text: string) {
    setPicker(null);
    const send = expressions?.send ?? onSend;
    const result = await send(replying ? composeReply(replying.author, replying.content, text, replyPing, memberNames) : text);
    if (result === false) return;
    if (replying) cancelReply();
    fieldRef.current?.focus({ preventScroll: true });
  }

  /**
   * A GIF is its link. In a channel the provider hears of it first, which also readies the
   * message's embed (waiting a moment at most); in a DM nobody does, and this app remembers it to
   * show it from what the picker loaded.
   */
  async function sendGif(gif: Gif, query: string) {
    setPicker(null);
    if (expressions?.where === "dm") sentInDm.set(gif.url, gif);
    else await Promise.race([shareGif(gif.id, query).catch(() => {}), new Promise((done) => setTimeout(done, 1500))]);
    await sendExpression(gif.url);
  }

  async function submit() {
    const field = fieldRef.current;
    const text = textRef.current.replace(/\s+$/, "").replace(/^\n+/, "");
    if ((!text.trim() && !hasAttachments) || sending) return;
    setSending(true);
    try {
      const result = await onSend(replying ? composeReply(replying.author, replying.content, text, replyPing, memberNames) : text);
      if (result === false) return;
      field?.replaceChildren();
      sync("");
      if (draftKey) drafts.delete(draftKey);
      setTrigger(null);
      onStopTyping?.();
      if (replying) cancelReply();
    } finally {
      setSending(false);
    }
  }

  /** The reply becomes a thread's: what you wrote goes there (onReplyInThread), and this field empties. */
  function replyInThread() {
    const text = textRef.current.replace(/\s+$/, "").replace(/^\n+/, "");
    if (!onReplyInThread?.(text)) return;
    fieldRef.current?.replaceChildren();
    sync("");
    if (draftKey) drafts.delete(draftKey);
    setTrigger(null);
    onStopTyping?.();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    // Mod+B, Mod+I, Mod+U mark the selection as Discord does (not the webview's own rich text).
    const formatted = applyFormatShortcut(e.currentTarget, e, isMac);
    if (formatted !== null) {
      e.preventDefault();
      sync(formatted);
      if (formatted.trim()) onTyping?.();
      return;
    }
    if (suggestionsOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setActive((i) => (i + delta + options.length) % options.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        complete(Math.min(active, options.length - 1));
        return;
      }
    }
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      insertLineBreak(e.currentTarget as HTMLDivElement);
      sync(getDivPlainText(e.currentTarget));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "ArrowUp" && textRef.current.length === 0 && onEditLast?.()) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && replying) {
      e.preventDefault();
      cancelReply();
    }
  }

  function onPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    e.preventDefault();
    if (e.clipboardData.files.length > 0) {
      onAttach?.(Array.from(e.clipboardData.files));
      return;
    }
    const pasted = e.clipboardData.getData("text/plain");
    if (!pasted) return;
    const field = e.currentTarget as HTMLDivElement;
    const text = getDivPlainText(field);
    const selection = window.getSelection();
    const start = selection && selection.rangeCount > 0 ? getCharOffset(field, selection.getRangeAt(0)) : text.length;
    const removed = selection?.toString().length ?? 0;
    const next = text.slice(0, start) + pasted + text.slice(start + removed);
    setEditableText(field, next, start + pasted.length);
    handleInput();
  }

  async function pasteFromMenu() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) insertAtCaret(text);
    } catch {
      // Clipboard access was denied.
    }
  }

  const canSend = !empty || hasAttachments;

  return (
    <div className="composer">
      <div className="composer-status" aria-live="polite">
        {reconnecting ? <span className="composer-reconnecting">Reconnecting…</span> : status}
      </div>
      <div
        ref={shellRef}
        className="composer-shell"
        data-focused={focused || undefined}
        onMouseDown={(e) => {
          // A press on the shell's padding focuses the field.
          if (e.target === e.currentTarget) {
            e.preventDefault();
            fieldRef.current?.focus();
          }
        }}
      >
        {replying && (
          <div className="composer-bar composer-reply">
            <span className="composer-bar-text">
              Replying to <strong>{replying.author}</strong>
              <span className="composer-reply-snippet">{snippetOf(replying.content, 80)}</span>
            </span>
            {onReplyInThread && (
              <Button size="sm" variant="ghost" icon={<ThreadIcon />} onClick={replyInThread}>
                Reply in thread
              </Button>
            )}
            <IconButton
              label={replyPing ? `Mentioning ${replying.author}` : `Not mentioning ${replying.author}`}
              icon={<AtSign />}
              size="sm"
              pressed={replyPing}
              onClick={() => setReplyPing(!replyPing)}
            />
            <IconButton label="Cancel reply" shortcut="Escape" icon={<X />} size="sm" onClick={cancelReply} />
          </div>
        )}
        {top}
        <div className="composer-row">
          {onAttach && (
            <>
              {onCreatePoll ? (
                <DropdownMenu
                  aria-label="Upload a file or create a poll"
                  trigger={<IconButton label="Upload a file or create a poll" icon={<Plus />} size="sm" className="composer-attach" />}
                  items={[
                    { label: "Upload a file", icon: <Paperclip />, onClick: () => fileRef.current?.click() },
                    { label: "Create poll", icon: <ChartBarBig />, onClick: onCreatePoll },
                  ]}
                />
              ) : (
                <IconButton label="Attach files" icon={<Paperclip />} size="sm" className="composer-attach" onClick={() => fileRef.current?.click()} />
              )}
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) onAttach(Array.from(e.target.files));
                  e.target.value = "";
                }}
              />
            </>
          )}
          <div className="composer-field-wrap">
            {empty && <div className="composer-placeholder" aria-hidden="true">{placeholder}</div>}
            <div
              ref={fieldRef}
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              aria-label={placeholder}
              aria-autocomplete="list"
              aria-expanded={suggestionsOpen}
              aria-controls={suggestionsOpen ? listId : undefined}
              aria-activedescendant={suggestionsOpen ? `${listId}-${active}` : undefined}
              spellCheck={spellcheck}
              className="composer-field"
              onInput={handleInput}
              onKeyDown={onKeyDown}
              onKeyUp={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") readTrigger();
              }}
              onPaste={onPaste}
              onFocus={() => setFocused(true)}
              onBlur={(e) => {
                setFocused(false);
                const selection = window.getSelection();
                if (selection && selection.rangeCount > 0 && e.currentTarget.contains(selection.anchorNode)) {
                  caretRef.current = getCharOffset(e.currentTarget, selection.getRangeAt(0));
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY });
              }}
            />
          </div>
          <div className="composer-actions">
            {gifs && (
              <IconButton
                label="GIFs"
                icon={<GifIcon />}
                size="sm"
                aria-haspopup="dialog"
                aria-expanded={!!picker}
                onClick={(e) => setPicker(picker ? null : { anchor: e.currentTarget, tab: "gifs" })}
              />
            )}
            <IconButton
              label="Emoji"
              icon={<Smile />}
              size="sm"
              aria-haspopup="dialog"
              aria-expanded={!!picker}
              onClick={(e) => setPicker(picker ? null : { anchor: e.currentTarget, tab: "emoji" })}
            />
            {showSendButton && (
              <IconButton
                type="button"
                label="Send message"
                shortcut="Enter"
                icon={<SendHorizontal />}
                size="sm"
                variant={canSend ? "primary" : "ghost"}
                disabled={!canSend || sending}
                className="composer-send"
                onClick={submit}
              />
            )}
          </div>
        </div>
      </div>

      {trigger && suggestionsOpen && (
        <Popover
          open
          anchor={trigger.anchor}
          side="top"
          align="start"
          offset={8}
          flush
          autoFocus="none"
          onOpenChange={(open) => { if (!open) setTrigger(null); }}
          className="suggest-popover"
          aria-label={trigger.trigger.kind === "mention" ? "Members" : "Emoji"}
        >
          <SuggestionList
            id={listId}
            label={trigger.trigger.kind === "mention" ? "Members" : "Emoji"}
            items={options}
            active={Math.min(active, options.length - 1)}
            onActive={setActive}
            onPick={complete}
          />
        </Popover>
      )}

      {picker && (
        <EmojiPicker
          key={picker.tab}
          placement="auto"
          anchor={picker.anchor}
          extras={expressions && {
            tab: picker.tab,
            onSticker: (sticker) => void sendExpression(stickerToken(sticker.id)),
            onGif: gifs ? (gif, query) => void sendGif(gif, query) : undefined,
          }}
          onSelect={(emoji) => {
            insertAtCaret(emoji);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Paste", icon: <ClipboardPaste />, shortcut: "Mod+V", onClick: pasteFromMenu },
            { type: "separator" },
            { label: "Spellcheck", checked: spellcheck, onClick: () => setSpellcheck(!spellcheck), keepOpen: true },
            { label: "Show send button", checked: showSendButton, onClick: () => setShowSendButton(!showSendButton), keepOpen: true },
          ]}
        />
      )}
    </div>
  );
}
