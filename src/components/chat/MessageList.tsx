import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { CornerDownRight, MessageSquareText, Paperclip } from "lucide-react";
import type { Message } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { mayPin, setPinned } from "@/stores/chat/pins.js";
import { newThreadDraftKey, useThreadStore, type ThreadConversation } from "@/stores/chat/threads.js";
import { useUIStore } from "@/stores/ui.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { namesById, nicknamesByUsername } from "@/lib/names.js";
import { Appear, Avatar, Button, ContextMenu, Dialog, IconButton, Spinner, TooltipBubble, isMac } from "@/components/ui/index.js";
import EmojiPicker from "@/components/EmojiPicker.js";
import { MessageRow, NO_REACTIONS } from "./MessageRow.js";
import { MessageToolbar } from "./MessageToolbar.js";
import { ImageViewer } from "./ImageViewer.js";
import { ChannelStart, Divider, JumpToPresent } from "./ListMarkers.js";
import { messageMenuEntries, shortcutFor, type MessageCapabilities } from "./messageActions.js";
import { buildListItems, firstUnreadAfter } from "./messageGroups.js";
import { renderMessageCached, snippetOf, type RenderedMessage } from "./renderMessage.js";
import { highlightHtml, searchTerms } from "./searchHighlight.js";
import { useMessageWindow } from "./useMessageWindow.js";
import { textChannelOrder, useSlideOnSearch, useSlideOnSwitch } from "./useSwitchMotion.js";
import { lastSeen, useChatUi } from "./chatUiStore.js";
import { useEmojiTooltip } from "./useEmojiTooltip.js";
import { formatClock, formatShortDateTime } from "./time.js";
import { linkAt } from "./formatting/confirmLink.js";
import { ChatNotice } from "./pins/ChatNotice.js";
import { ForwardDialog, openForward } from "./forward/ForwardDialog.js";
import { forwardBody } from "./forward/forwardBody.js";
import { findReplyTarget, threadNudges } from "./threads/nudge.js";

/** The index of message `id`, looked for from the newest back (what arrives, and what is read, is there). */
function lastIndexOf(messages: readonly Message[], id: string): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].id === id) return i;
  return -1;
}

/** Messages by id, the map made only once something asks. */
function lazyIndex(list: readonly Message[]): Pick<Map<string, Message>, "get" | "has"> {
  let map: Map<string, Message> | null = null;
  const index = () => (map ??= new Map(list.map((m) => [m.id, m])));
  return { get: (id) => index().get(id), has: (id) => index().has(id) };
}

/** A thread's list and search results offer no Continue in a thread. */
const NO_NUDGES: ReadonlySet<string> = new Set();

/** Start loading older messages this close to the top. */
const LOAD_MORE_PX = 400;
const FLASH_MS = 1_600;

/** What's open on a message: its menu (from a right-click, or the toolbar's More), or the reaction picker. */
type Overlay =
  | { kind: "menu"; messageId: string; x: number; y: number; link: string | null; linkMasked?: boolean; imageSrc: string | null; besideToolbar: boolean }
  | { kind: "picker"; messageId: string; anchor: HTMLElement };

/** The reading state of the open channel, reset when it changes. */
interface ChannelView {
  channelId: string | null;
  /** When you opened it: later messages arrived while you were here. */
  shownAt: number;
  /** The newest message you had seen before opening it. */
  entryLastSeen: string | undefined;
  /** A message that arrived while you were scrolled up or away. */
  liveUnreadId: string | null;
  /** You've replied since: no divider. */
  cleared: boolean;
}

function openView(channelId: string | null): ChannelView {
  return { channelId, shownAt: Date.now(), entryLastSeen: channelId ? lastSeen.get(channelId) : undefined, liveUnreadId: null, cleared: false };
}

function rowElement(scroller: HTMLElement | null, id: string): HTMLElement | null {
  return scroller?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? null;
}

/**
 * The open channel's messages; with `thread`, the open thread's beside it (ThreadPanel): the same
 * list on the thread's own messages, paging and uploads.
 */
export function MessageList({ thread }: { thread?: ThreadConversation } = {}) {
  const channel = useChatStore(useShallow((s) => ({
    messages: s.messages, searchResults: thread ? null : s.searchResults, searchQuery: s.searchQuery, members: s.members, channels: s.channels,
    reactions: s.reactions, customEmojis: s.customEmojis, activeChannelId: s.activeChannelId, hasMoreMessages: s.hasMoreMessages,
    loadingMessages: s.loadingMessages, messagesLoad: s.messagesLoad,
  })));
  const { searchResults, searchQuery, members, channels, customEmojis } = channel;
  const { messages, reactions, activeChannelId, hasMoreMessages, loadingMessages, messagesLoad } = thread ?? channel;
  const threads = useThreadStore((s) => s.threads);
  const followingThreads = useThreadStore((s) => s.following);
  // The stores' actions never change, so they are read where they're used.
  const { addReaction, removeReaction, editMessage, deleteMessage, suppressEmbeds } = useChatStore.getState();
  const { loadMoreMessages, uploadFile, retryMessages } = thread ?? useChatStore.getState();
  const { startThread, openThread, setFollowing } = useThreadStore.getState();
  // Pins: admins pin and unpin.
  const canPin = useChatStore(mayPin);
  const { startEditing, stopEditing, startReply, focusComposer } = useChatUi.getState();
  const editingId = useChatUi((s) => s.editingId);
  const self = useAuthStore((s) => s.user);
  // The owner and admins delete anyone's message.
  const isAdmin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
    return role === "owner" || role === "admin";
  });
  const highlightOwnMessages = useUIStore((s) => s.highlightOwnMessages);

  const searching = searchResults !== null;
  // Opening another channel slides its messages in from its side of the list; results open forward.
  const paneRef = useRef<HTMLDivElement>(null);
  useSlideOnSwitch(paneRef, thread ? null : activeChannelId, () => textChannelOrder(channels));
  useSlideOnSearch(paneRef, searching);
  const list = searchResults ?? messages;
  const channelName = thread?.name ?? channels.find((c) => c.id === activeChannelId)?.name ?? "";
  // Search results say where each came from: its channel, or its thread.
  const channelNames = useMemo(() => new Map([...channels, ...Object.values(threads)].map((c) => [c.id, c.name])), [channels, threads]);
  const membersById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const membersByName = useMemo(() => new Map(members.map((m) => [m.username, m])), [members]);
  // The server shows people by their nicknames there: authors, reply quotes, mentions.
  const displayNames = namesById(members);
  const nicknames = nicknamesByUsername(members);
  const selfUsername = self?.username;
  const selfId = self?.id;

  // Rendering (twemoji, regexes) is the expensive part; keep it out of hover and keystroke renders,
  // and render each message once: a new message or an older page renders only those.
  const renderCtx = useMemo(
    () => ({ customEmojis, apiBase: API_BASE, memberNames, selfUsername, nicknames }),
    [customEmojis, memberNames, selfUsername, nicknames],
  );
  // Search results mark the words that matched.
  const terms = useMemo(() => (searching ? searchTerms(searchQuery) : []), [searching, searchQuery]);
  // Each message's body, looked up through the renderer's own memory (by message object): nothing
  // here walks the whole history when a message arrives. The same function while the context and
  // search terms are, so what is built from it can build on what it built before.
  const bodyOf = useMemo(() => {
    const highlighted = new WeakMap<RenderedMessage, RenderedMessage>();
    return (msg: Message): RenderedMessage => {
      // A forward shows its snapshot's text, not `content` (its mentions defused).
      const body = msg.forward ? forwardBody(msg.forward, renderCtx) : renderMessageCached(msg, msg.content, renderCtx);
      if (terms.length === 0) return body;
      let shown = highlighted.get(body);
      if (!shown) {
        shown = { ...body, html: highlightHtml(body.html, terms) };
        highlighted.set(body, shown);
      }
      return shown;
    };
  }, [renderCtx, terms]);

  /** Someone as the server shows them: their nickname, else their username. */
  const nameOf = useCallback((userId: string) => (
    displayNames.get(userId) ?? (userId === selfId ? (selfUsername ?? "You") : userId.slice(0, 8))
  ), [displayNames, selfId, selfUsername]);
  /** Their username, which a reply's quote names (so a ping mentions them whatever they're called). */
  const usernameOf = useCallback((userId: string) => (
    membersById.get(userId)?.username ?? (userId === selfId ? (selfUsername ?? "You") : userId.slice(0, 8))
  ), [membersById, selfId, selfUsername]);

  // ── Reading state: unread divider, arrivals ──

  const [view, setView] = useState(() => openView(activeChannelId));
  if (view.channelId !== activeChannelId) setView(openView(activeChannelId));
  const entryUnreadId = useMemo(
    () => firstUnreadAfter(messages, view.entryLastSeen, selfId, view.shownAt),
    [messages, view.entryLastSeen, selfId, view.shownAt],
  );
  const forceHead = useCallback((m: Message) => !!bodyOf(m).reply, [bodyOf]);
  const unreadFromId = searching || view.cleared ? null : (entryUnreadId ?? view.liveUnreadId);

  const items = useMemo(() => buildListItems(list, {
    unreadFromId,
    grouped: !searching,
    forceHead,
  }), [list, unreadFromId, searching, forceHead]);

  // Messages collecting replies in the channel offer Continue in a thread (a channel's list only).
  const lastNudges = useRef<ReadonlySet<string>>(NO_NUDGES);
  const nudges = useMemo(() => {
    const next = thread || searching ? NO_NUDGES : threadNudges(
      messages,
      (m) => bodyOf(m).reply,
      (username) => membersByName.get(username)?.userId,
      Date.now(),
    );
    // The same set as before stays the same object: the rows' heights depend on it.
    const same = next.size === lastNudges.current.size && [...next].every((id) => lastNudges.current.has(id));
    if (!same) lastNudges.current = next;
    return lastNudges.current;
  }, [thread, searching, messages, bodyOf, membersByName]);

  // ── Hover, menus, editing (and what the window keeps mounted for them) ──

  const [hoverId, setHoverId] = useState<string | null>(null);
  /** The row focused from the keyboard: it shows its toolbar, so Tab reaches the actions. */
  const [keyboardId, setKeyboardId] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  // Looked up on an action or a keyboard focus, not on every render: made when first asked.
  const byId = useMemo(() => lazyIndex(list), [list]);
  const lastMessageId = list[list.length - 1]?.id;
  const rovingId = focusId && byId.has(focusId) ? focusId : lastMessageId;

  // ── Scrolling: only the rows near the view are mounted ──

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // The channel's first page: until it is in, the list can't say whether there is history.
  const firstPage = searching || !activeChannelId ? "done" : messagesLoad;
  // The start only once the server has said there is nothing older.
  const showStart = firstPage === "done" && !searching && !hasMoreMessages && !!activeChannelId;
  const anchor = useMessageWindow({
    scrollRef,
    contentRef,
    items,
    // A row's height follows its message (its object, a new one when it changes), its reactions,
    // its place in a group, editing and Continue in a thread.
    sigOf: (i) => {
      const item = items[i];
      return item.kind === "message"
        ? [reactions[item.message.id] ?? NO_REACTIONS, item.head, editingId === item.message.id, nudges.has(item.message.id)]
        : [];
    },
    sigDeps: [items, reactions, editingId, nudges],
    resetKey: `${activeChannelId}:${searching ? "search" : "chat"}:${searching ? searchResults?.[0]?.id ?? "" : ""}`,
    enabled: !searching,
    keep: [editingId, overlay?.messageId, rovingId],
    // The start, the first page's loading row or error, an older page's loading row.
    above: `${showStart}:${firstPage}:${loadingMessages}`,
  });
  const { atBottom, itemTop, reveal } = anchor;

  // Search results read from the top (newest first).
  useEffect(() => {
    if (searching) scrollRef.current?.scrollTo({ top: 0 });
  }, [searching, searchResults]);

  const last = messages[messages.length - 1];
  const previousLastId = useRef<string | undefined>(undefined);
  // Messages from others arriving while you're scrolled up or in another window mark where unread
  // starts (several can land in one render); sending one yourself clears the divider.
  useEffect(() => {
    const before = previousLastId.current;
    previousLastId.current = last?.id;
    if (!last || searching || before === last.id) return;
    const from = before ? lastIndexOf(messages, before) + 1 : messages.length - 1;
    const arrivals = messages.slice(Math.max(0, from)).filter((m) => new Date(m.createdAt).getTime() > view.shownAt);
    if (arrivals.length === 0) return;
    if (last.senderId === selfId) {
      if (!view.cleared) setView((v) => ({ ...v, cleared: true, liveUnreadId: null }));
      return;
    }
    const firstFromOthers = arrivals.find((m) => m.senderId !== selfId);
    if (firstFromOthers && !view.liveUnreadId && (!atBottom || !document.hasFocus())) {
      setView((v) => ({ ...v, liveUnreadId: firstFromOthers.id, cleared: false }));
    }
    // Only when a new message arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last?.id]);

  // Remember the newest message you've seen, while you're at the bottom of a focused window.
  useEffect(() => {
    if (!activeChannelId || !last || searching) return;
    const mark = () => {
      if (atBottom && document.hasFocus()) lastSeen.set(activeChannelId, last.id);
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [activeChannelId, last, atBottom, searching]);

  // Coming back to unread messages above the fold: start at the divider, not the bottom.
  const shownDividerFor = useRef<string | null>(null);
  useEffect(() => {
    if (!entryUnreadId || shownDividerFor.current === view.channelId) return;
    shownDividerFor.current = view.channelId;
    const scroller = scrollRef.current;
    if (!scroller) return;
    // Where it is drawn, or out of the window, where it would be.
    const divider = scroller.querySelector<HTMLElement>(".msg-divider-unread");
    const unmounted = divider ? null : itemTop("unread");
    if (!divider && unmounted === null) return;
    const top = divider ? divider.getBoundingClientRect().top - scroller.getBoundingClientRect().top : unmounted! - scroller.scrollTop;
    if (top < 0) scroller.scrollTop += top - 24;
  }, [entryUnreadId, view.channelId, itemTop]);

  const newCount = useMemo(() => {
    if (!view.liveUnreadId) return 0;
    const from = lastIndexOf(messages, view.liveUnreadId);
    return from < 0 ? 0 : messages.slice(from).filter((m) => m.senderId !== selfId).length;
  }, [messages, view.liveUnreadId, selfId]);
  const liveUnread = view.liveUnreadId ? messages[lastIndexOf(messages, view.liveUnreadId)] : undefined;

  // ── Menus, editing ──

  const [deleting, setDeleting] = useState<{ message: Message; authorName: string; authorImage?: string | null } | null>(null);
  const [removingEmbeds, setRemovingEmbeds] = useState<string | null>(null);
  const removeEmbeds = useCallback((id: string, skipConfirm: boolean) => {
    if (skipConfirm) suppressEmbeds(id);
    else setRemovingEmbeds(id);
  }, [suppressEmbeds]);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const jumpTarget = useChatStore((s) => s.jumpTarget);
  const emojiTip = useEmojiTooltip();
  const tipId = useId();

  const inThread = !!thread;
  const capsFor = useCallback((msg: Message, extra?: Pick<MessageCapabilities, "link" | "linkMasked" | "imageSrc">): MessageCapabilities => {
    const own = msg.senderId === selfId;
    // A sticker has no text to edit or copy.
    const sticker = !!bodyOf(msg).sticker;
    return {
      canReact: !searching,
      canReply: !searching,
      // A forward shows the original as it was; a poll's text is its question; a sticker has none.
      canEdit: own && !searching && !msg.forward && !msg.poll && !sticker,
      canDelete: own || (isAdmin && !searching),
      hasText: msg.content.trim().length > 0 && !sticker,
      // Pins are listed in the channel's header, so a thread's messages aren't pinned.
      canPin: canPin && !inThread,
      pinned: !!msg.pinnedAt,
      canForward: true,
      // A thread starts from a channel's message, not a thread's.
      canThread: !inThread && !searching,
      hasThread: !!msg.thread,
      followingThread: !!msg.thread && !!followingThreads[msg.thread.id],
      ...extra,
    };
  }, [selfId, searching, canPin, bodyOf, inThread, isAdmin, followingThreads]);

  // The row may be out of the window: it is mounted first, then brought into view.
  const flash = useCallback((id: string) => {
    reveal(id, (el) => {
      el.scrollIntoView({ block: "center" });
      setFlashId(id);
      setTimeout(() => setFlashId((current) => (current === id ? null : current)), FLASH_MS);
    });
  }, [reveal]);

  // A jump (jumpToMessage: a search result, a pin): once its message is in, bring it into view.
  useEffect(() => {
    if (!jumpTarget || searching || jumpTarget.channelId !== activeChannelId) return;
    if (!messages.some((m) => m.id === jumpTarget.messageId)) return;
    useChatStore.setState({ jumpTarget: null });
    requestAnimationFrame(() => flash(jumpTarget.messageId));
  }, [jumpTarget, messages, searching, activeChannelId, flash]);

  const act = useCallback((id: string, action: "react" | "reply" | "thread" | "edit" | "copy" | "delete", anchorEl?: HTMLElement | null) => {
    const msg = byId.get(id);
    if (!msg) return;
    const caps = capsFor(msg);
    switch (action) {
      case "react": {
        if (!caps.canReact) return;
        const el = anchorEl ?? rowElement(scrollRef.current, id);
        if (el) setOverlay({ kind: "picker", messageId: id, anchor: el });
        return;
      }
      // In a channel, replying is the message's thread: opened (or started on your first message)
      // with its composer ready. In a thread, where threads don't nest, a reply quotes inline.
      case "reply":
      case "thread":
        if (caps.canThread) {
          startThread(msg);
          focusComposer(msg.thread ? msg.thread.id : newThreadDraftKey(msg.id));
        } else if (action === "reply" && caps.canReply && activeChannelId) {
          startReply({ channelId: activeChannelId, messageId: id, author: usernameOf(msg.senderId), authorName: nameOf(msg.senderId), content: msg.content });
        }
        return;
      case "edit":
        if (caps.canEdit) startEditing(id);
        return;
      case "copy":
        if (caps.hasText) navigator.clipboard.writeText(msg.forward?.content ?? msg.content).catch(() => {});
        return;
      case "delete":
        if (!caps.canDelete) return;
        setDeleting({ message: msg, authorName: nameOf(msg.senderId), authorImage: membersById.get(msg.senderId)?.image ?? (msg.senderId === selfId ? self?.image : null) });
    }
  }, [byId, capsFor, activeChannelId, startReply, startThread, focusComposer, nameOf, usernameOf, startEditing, membersById, selfId, self?.image]);

  /** A message's menu: everything from a right-click, the rest of it from the toolbar's More. */
  const menuFor = (msg: Message, from: { besideToolbar: boolean; link?: string | null; linkMasked?: boolean; imageSrc?: string | null }) => (
    messageMenuEntries(capsFor(msg, { link: from.link, linkMasked: from.linkMasked, imageSrc: from.imageSrc }), {
      react: () => act(msg.id, "react", rowElement(scrollRef.current, msg.id)?.querySelector<HTMLElement>(".msg-toolbar button")),
      reply: () => act(msg.id, "reply"),
      edit: () => act(msg.id, "edit"),
      copyText: () => act(msg.id, "copy"),
      remove: () => act(msg.id, "delete"),
      togglePin: () => setPinned(msg.id, !msg.pinnedAt),
      forward: () => openForward(msg),
      thread: () => act(msg.id, "thread"),
      toggleFollow: () => {
        if (msg.thread) void setFollowing(msg.thread.id, !followingThreads[msg.thread.id]);
      },
    }, { besideToolbar: from.besideToolbar })
  );

  const onRowContextMenu = useCallback((e: MouseEvent<HTMLDivElement>, id: string) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const isImage = target instanceof HTMLImageElement && !target.classList.contains("emoji") && !target.classList.contains("custom-emoji");
    setOverlay({
      kind: "menu", messageId: id, x: e.clientX, y: e.clientY,
      ...linkAt(target),
      imageSrc: isImage ? target.src : null,
      besideToolbar: false,
    });
  }, []);

  const onRowKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (e.target !== e.currentTarget) return;
    const row = e.currentTarget;
    // The next message in the list, mounted first if it is out of the window.
    const move = (delta: number) => {
      const nextId = latest.current.neighbor(id, delta);
      if (nextId) {
        e.preventDefault();
        setFocusId(nextId);
        latest.current.reveal(nextId, (next) => next.focus());
      }
    };
    if (e.key === "ArrowUp") return move(-1);
    if (e.key === "ArrowDown") return move(1);
    if (e.key === "Escape") {
      e.preventDefault();
      focusComposer(activeChannelId);
      return;
    }
    const keyboard = row.matches(":focus-visible");
    const shortcut = keyboard || (e.key.toLowerCase() === "c" && (e.metaKey || e.ctrlKey)) ? shortcutFor(e, isMac) : null;
    if (shortcut === "copy" && window.getSelection()?.toString()) return;
    if (shortcut) {
      e.preventDefault();
      latest.current.act(id, shortcut, null);
      return;
    }
    // Typing on a message you clicked goes to the composer.
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) focusComposer(activeChannelId);
  }, [focusComposer, activeChannelId]);

  const replyClick = useCallback((id: string) => {
    const msg = byId.get(id);
    const reply = msg && bodyOf(msg).reply;
    if (!msg || !reply) return;
    // The quote holds the author and the first line: the latest such message before this one.
    const index = messages.findIndex((m) => m.id === id);
    const target = findReplyTarget(messages, index, reply, membersByName.get(reply.author)?.userId);
    if (target) flash(target.id);
  }, [byId, bodyOf, messages, membersByName, flash]);

  /** The message `delta` rows from `id` (in search results, the result), past any divider. */
  const neighbor = useCallback((id: string, delta: number) => {
    let i = items.findIndex((item) => item.key === id);
    if (i < 0) return null;
    for (i += delta; i >= 0 && i < items.length; i += delta) {
      if (items[i].kind === "message") return items[i].key;
    }
    return null;
  }, [items]);

  // Rows are memoized (MessageRow), so they get callbacks that never change, which call the
  // latest `act` and `replyClick`: those change with every message that arrives or loads.
  const latest = useRef({ act, replyClick, neighbor, reveal });
  useLayoutEffect(() => {
    latest.current = { act, replyClick, neighbor, reveal };
  });
  const onReplyClick = useCallback((id: string) => latest.current.replyClick(id), []);
  const onContinueInThread = useCallback((id: string) => latest.current.act(id, "thread"), []);
  const onAddReaction = useCallback((id: string, el: HTMLElement) => latest.current.act(id, "react", el), []);
  const onToggleReaction = useCallback((id: string, emoji: string, reacted: boolean) => (
    reacted ? removeReaction(id, emoji) : addReaction(id, emoji)
  ), [addReaction, removeReaction]);
  const onSaveEdit = useCallback((id: string, text: string) => {
    editMessage(id, text);
    stopEditing(activeChannelId);
  }, [editMessage, stopEditing, activeChannelId]);
  const onCancelEdit = useCallback(() => stopEditing(activeChannelId), [stopEditing, activeChannelId]);

  const toolbarFor = overlay?.messageId ?? hoverId ?? keyboardId;

  const onRowFocusChange = useCallback((id: string, focused: boolean, e: FocusEvent<HTMLDivElement>) => {
    if (!focused) setKeyboardId((current) => (current === id ? null : current));
    else if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) setKeyboardId(id);
  }, []);
  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    for (const file of Array.from(e.dataTransfer.files)) uploadFile(file);
  }

  const overlayMsg = overlay ? byId.get(overlay.messageId) : undefined;
  const deletePreview = deleting ? snippetOf(deleting.message.content, 240) : "";
  const deleteAttachments = deleting?.message.attachments?.length ?? 0;

  return (
    <div ref={paneRef} className="msg-pane">
      <div
        ref={scrollRef}
        className="msg-scroll"
        data-highlight-own={highlightOwnMessages || undefined}
        data-search={searching || undefined}
        role="list"
        aria-label={searching ? "Search results" : `Messages in #${channelName}`}
        onScroll={() => {
          anchor.onScroll();
          emojiTip.hide();
          const el = scrollRef.current;
          if (el && !searching && el.scrollTop < LOAD_MORE_PX && hasMoreMessages && !loadingMessages) loadMoreMessages();
        }}
        onMouseOver={(e) => emojiTip.onMouseOver(e.target as HTMLElement)}
        onMouseLeave={emojiTip.hide}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files") || searching) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setDragging(false);
        }}
        onDrop={handleDrop}
      >
        <div ref={contentRef} className="msg-content">
          {showStart && (thread ? thread.start : (
            <ChannelStart icon={<MessageSquareText />} title={<>Welcome to {channelName}</>} />
          ))}
          {/* The first page: nothing at first, a spinner if it takes a while (CSS), or a way to try again. */}
          {firstPage === "loading" && <div className="msg-loading" data-first=""><Spinner size={16} label="Loading messages" /></div>}
          {firstPage === "error" && (
            <div className="msg-load-error" role="status">
              <span>Couldn't load messages.</span>
              <Button size="sm" variant="secondary" onClick={() => void retryMessages()}>Retry</Button>
            </div>
          )}
          {loadingMessages && <div className="msg-loading"><Spinner size={16} label="Loading older messages" /></div>}
          {anchor.entries.map((entry) => {
            // Rows out of the window: a spacer exactly as tall as they are.
            if ("space" in entry) return <div key={entry.key} style={{ height: entry.space }} aria-hidden="true" />;
            const item = items[entry.index];
            if (item.kind === "day") return <Divider key={item.key} label={item.label} />;
            if (item.kind === "unread") return <Divider key={item.key} label="New" unread />;
            const msg = item.message;
            const body = bodyOf(msg);
            const own = msg.senderId === selfId;
            const editing = editingId === msg.id;
            const showToolbar = toolbarFor === msg.id && !editing;
            return (
              <MessageRow
                key={item.key}
                message={msg}
                serverPreviews
                body={body}
                head={item.head}
                authorId={msg.senderId}
                authorName={nameOf(msg.senderId)}
                authorImage={membersById.get(msg.senderId)?.image ?? (own ? self?.image : null)}
                replyAuthorName={body.reply ? (nicknames.get(body.reply.author) ?? body.reply.author) : undefined}
                replyAuthorImage={body.reply ? membersByName.get(body.reply.author)?.image : null}
                // Your own @here or @everyone doesn't mention you.
                mentionsMe={body.mentionsMe && !own}
                own={own}
                channelLabel={searching ? (channelNames.get(msg.channelId) ?? "unknown") : null}
                active={overlay?.messageId === msg.id}
                flash={flashId === msg.id}
                // Its entrance plays once, not again when it comes back into the window.
                fresh={!searching && new Date(msg.createdAt).getTime() > view.shownAt && !anchor.isRemount(msg.id)}
                focusTarget={msg.id === rovingId}
                editing={editing}
                reactions={reactions[msg.id] ?? NO_REACTIONS}
                customEmojis={customEmojis}
                selfId={selfId}
                nameOf={nameOf}
                toolbar={showToolbar ? (
                  searching ? (
                    <div className="msg-toolbar" role="toolbar" aria-label="Result actions">
                      <IconButton
                        label="Jump to message"
                        icon={<CornerDownRight />}
                        size="sm"
                        onClick={() => {
                          // A thread's message: its thread opens beside its channel.
                          if (threads[msg.channelId]) return void openThread(msg.channelId);
                          void useChatStore.getState().jumpToMessage({
                            channelId: msg.channelId, messageId: msg.id, createdAt: msg.createdAt,
                          });
                        }}
                      />
                    </div>
                  ) : (
                    <MessageToolbar
                      caps={capsFor(msg)}
                      menuOpen={overlay?.kind === "menu" && overlay.messageId === msg.id}
                      onReact={(el) => act(msg.id, "react", el)}
                      onReply={() => act(msg.id, "reply")}
                      onThread={() => act(msg.id, "thread")}
                      onEdit={() => act(msg.id, "edit")}
                      onMore={menuFor(msg, { besideToolbar: true }).length > 0 ? (el) => {
                        const rect = el.getBoundingClientRect();
                        setOverlay({ kind: "menu", messageId: msg.id, x: rect.right, y: rect.bottom + 4, link: null, imageSrc: null, besideToolbar: true });
                      } : undefined}
                    />
                  )
                ) : undefined}
                onHover={setHoverId}
                onContextMenu={onRowContextMenu}
                onKeyDown={onRowKeyDown}
                onFocusChange={onRowFocusChange}
                onReplyClick={onReplyClick}
                onToggleReaction={onToggleReaction}
                onAddReaction={onAddReaction}
                onRemoveEmbeds={removeEmbeds}
                onSaveEdit={onSaveEdit}
                onCancelEdit={onCancelEdit}
                onOpenThread={thread ? undefined : openThread}
                nudge={nudges.has(msg.id)}
                onContinueInThread={onContinueInThread}
              />
            );
          })}
        </div>
      </div>

      <Appear show={dragging}>
        <div className="msg-drop" aria-hidden="true">
          <Paperclip />
          <span>Drop to attach to {channelName}</span>
        </div>
      </Appear>

      <Appear show={!searching && !atBottom && (anchor.far || newCount > 0)}>
        <JumpToPresent
          newCount={newCount}
          since={liveUnread ? formatClock(liveUnread.createdAt) : null}
          onJump={() => anchor.scrollToBottom(!anchor.far)}
        />
      </Appear>
      <ChatNotice />
      <ForwardDialog />

      {emojiTip.tip && (
        <TooltipBubble
          id={tipId}
          anchor={emojiTip.tip.anchor}
          side="top"
          align="center"
          content={(
            <span className="msg-emoji-tip">
              <img src={emojiTip.tip.src} alt="" />
              <span>
                <strong>{emojiTip.tip.label}</strong>
                <span className="msg-emoji-tip-sub">{emojiTip.tip.subtitle}</span>
              </span>
            </span>
          )}
        />
      )}

      {overlay?.kind === "menu" && overlayMsg && (
        <ContextMenu
          x={overlay.x}
          y={overlay.y}
          aria-label="Message actions"
          // An item may open the picker in the menu's place; only close what is still the menu.
          onClose={() => setOverlay((o) => (o?.kind === "menu" ? null : o))}
          items={menuFor(overlayMsg, overlay)}
        />
      )}

      {overlay?.kind === "picker" && (
        <EmojiPicker
          placement="auto"
          anchor={overlay.anchor}
          onSelect={(emoji) => {
            const groups = reactions[overlay.messageId] ?? [];
            const mine = groups.some((g) => g.emoji === emoji && !!selfId && g.userIds.includes(selfId));
            if (!mine) addReaction(overlay.messageId, emoji);
            setOverlay(null);
          }}
          onClose={() => setOverlay(null)}
        />
      )}

      {/* Shift-clicking the remove control skips this. */}
      <Dialog
        open={removingEmbeds !== null}
        onClose={() => setRemovingEmbeds(null)}
        size="sm"
        title="Remove embeds"
        description="The previews of this message's links will be removed for everyone. Hold Shift when you click the remove button to skip this."
        footer={(
          <>
            <Button variant="ghost" onClick={() => setRemovingEmbeds(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                if (removingEmbeds) suppressEmbeds(removingEmbeds);
                setRemovingEmbeds(null);
              }}
            >
              Remove embeds
            </Button>
          </>
        )}
      />

      {/* One per chat view: the channel's shows a thread's images too. */}
      {!thread && <ImageViewer />}

      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        size="sm"
        title={deleting && deleting.message.senderId !== selfId ? `Delete ${deleting.authorName}'s message` : "Delete message"}
        description="It will be removed for everyone. This can't be undone."
        footer={(
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                if (deleting) deleteMessage(deleting.message.id);
                setDeleting(null);
              }}
            >
              Delete
            </Button>
          </>
        )}
      >
        {/* The message itself, so you can see it's the right one. */}
        {deleting && (
          <div className="delete-preview">
            <Avatar name={deleting.authorName} src={deleting.authorImage} size={32} decorative />
            <div className="delete-preview-text">
              <div className="delete-preview-header">
                <span className="delete-preview-author">{deleting.authorName}</span>
                <time className="delete-preview-time" dateTime={deleting.message.createdAt}>{formatShortDateTime(deleting.message.createdAt)}</time>
              </div>
              {deletePreview && <p className="delete-preview-body">{deletePreview}</p>}
              {deleteAttachments > 0 && (
                <p className="delete-preview-meta">{deleteAttachments} {deleteAttachments === 1 ? "attachment" : "attachments"}</p>
              )}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
