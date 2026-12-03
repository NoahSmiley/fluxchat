import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AtSign, ClipboardPaste, Paperclip, SendHorizontal, Smile } from "lucide-react";
import type { CustomEmoji, PresenceStatus } from "@/types/shared.js";
import { Avatar, ContextMenu, IconButton, Popover, type AvatarStatus } from "@/components/ui/index.js";
import {
  getCharOffset, getDivPlainText, getTextBeforeCursor, insertLineBreak, setCursorAtOffset, setEditableText, twemojifyKeepingCaret,
} from "@/lib/contentEditable.js";
import { EmojiGlyph } from "@/components/EmojiGrid.js";
import { emojiSuggestions, findTrigger, type Trigger } from "./autocomplete.js";
import { SuggestionList, type Suggestion } from "./SuggestionList.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

const MAX_MEMBER_SUGGESTIONS = 8;
const SUGGESTION_WIDTH = 320;
const STATUS_LABELS: Partial<Record<PresenceStatus, string>> = { idle: "Idle", dnd: "Do not disturb", offline: "Offline", invisible: "Offline" };

export interface Mentionable {
  userId: string;
  username: string;
  image?: string | null;
  /** Presence, when known: a dot on the avatar and "Idle" or "Offline" on the right. */
  status?: PresenceStatus;
}

/** Drafts survive switching channels (this window only). */
const drafts = new Map<string, string>();

export interface ComposerProps {
  /** The conversation; switching it saves the draft and loads that conversation's. */
  draftKey: string | null;
  placeholder: string;
  /** Send the text. Return false to keep the draft (the send failed). */
  onSend: (text: string) => boolean | void | Promise<boolean | void>;
  /** Attachments are waiting, so an empty message can still be sent. */
  hasAttachments?: boolean;
  /** Enables the attach button and pasting files. */
  onAttach?: (files: File[]) => void;
  /** People to @mention. Omit to turn mentions off. */
  mentionables?: Mentionable[];
  customEmojis: CustomEmoji[];
  onTyping?: () => void;
  onStopTyping?: () => void;
  /** ArrowUp in an empty composer: edit your last message. Return true if it did. */
  onEditLast?: () => boolean;
  /** Escape in the composer (cancel a reply). Return true if it did something. */
  onEscape?: () => boolean;
  /** Above the field, inside the composer: a reply bar, upload chips. */
  top?: ReactNode;
  /** The line above the composer: who is typing. */
  status?: ReactNode;
  /** Bump to move focus into the field. */
  focusTick?: number;
  spellcheck: boolean;
  showSendButton: boolean;
  onSpellcheckChange: (on: boolean) => void;
  onShowSendButtonChange: (on: boolean) => void;
}

type Option = Suggestion & { value: string };
/** A box on screen (the composer's top edge), where suggestions open. */
interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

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
  draftKey, placeholder, onSend, hasAttachments = false, onAttach, mentionables, customEmojis, onTyping, onStopTyping,
  onEditLast, onEscape, top, status, focusTick, spellcheck, showSendButton, onSpellcheckChange, onShowSendButtonChange,
}: ComposerProps) {
  const listId = useId().replace(/:/g, "");
  const shellRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef("");
  /** Caret saved on blur, so emoji picked in the picker land where you left off. */
  const caretRef = useRef<number | null>(null);
  const [empty, setEmpty] = useState(true);
  const [trigger, setTrigger] = useState<{ trigger: Trigger; anchor: Rect } | null>(null);
  const [active, setActive] = useState(0);
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);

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

  useEffect(() => {
    if (!focusTick) return;
    const field = fieldRef.current;
    if (!field) return;
    field.focus();
    setCursorAtOffset(field, getDivPlainText(field).length);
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
          leading: <span className="suggest-avatar"><Avatar name={m.username} src={m.image} size={20} status={(m.status ?? null) as AvatarStatus | null} decorative /></span>,
          label: m.username,
          hint: m.status ? STATUS_LABELS[m.status] : undefined,
        }));
      return [...people, ...special];
    }
    if (kind === "emoji") {
      return emojiSuggestions(query, customEmojis).map((cell): Option => ({
        key: cell.key,
        value: cell.value,
        leading: <EmojiGlyph cell={cell} className="suggest-emoji" />,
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

  async function submit() {
    const field = fieldRef.current;
    const text = textRef.current.replace(/\s+$/, "").replace(/^\n+/, "");
    if ((!text.trim() && !hasAttachments) || sending) return;
    setSending(true);
    try {
      const result = await onSend(text);
      if (result === false) return;
      field?.replaceChildren();
      sync("");
      if (draftKey) drafts.delete(draftKey);
      setTrigger(null);
      onStopTyping?.();
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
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
    if (e.key === "Escape" && onEscape?.()) {
      e.preventDefault();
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
      <div className="composer-status" aria-live="polite">{status}</div>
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
        {top}
        <div className="composer-row">
          {onAttach && (
            <>
              <IconButton label="Attach files" icon={<Paperclip />} size="sm" className="composer-attach" onClick={() => fileRef.current?.click()} />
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
              className="composer-field message-input"
              data-testid="message-input"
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
            <IconButton
              label="Emoji"
              icon={<Smile />}
              size="sm"
              aria-haspopup="dialog"
              aria-expanded={!!pickerAnchor}
              onClick={(e) => setPickerAnchor(pickerAnchor ? null : e.currentTarget)}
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
            label={trigger.trigger.kind === "mention" ? "Members" : `Emoji matching :${trigger.trigger.query}`}
            items={options}
            active={Math.min(active, options.length - 1)}
            onActive={setActive}
            onPick={complete}
          />
        </Popover>
      )}

      {pickerAnchor && (
        <Suspense fallback={null}>
          <EmojiPicker
            placement="auto"
            anchor={pickerAnchor}
            onSelect={(emoji) => {
              insertAtCaret(emoji);
              setPickerAnchor(null);
            }}
            onClose={() => setPickerAnchor(null)}
          />
        </Suspense>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Paste", icon: <ClipboardPaste />, shortcut: "Mod+V", onClick: pasteFromMenu },
            { type: "separator" },
            { label: "Spellcheck", checked: spellcheck, onClick: () => onSpellcheckChange(!spellcheck), keepOpen: true },
            { label: "Show send button", checked: showSendButton, onClick: () => onShowSendButtonChange(!showSendButton), keepOpen: true },
          ]}
        />
      )}
    </div>
  );
}
