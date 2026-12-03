import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { CornerDownRight, Paperclip } from "lucide-react";
import type { Message } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { ContextMenu, IconButton, Spinner, TooltipBubble, isMac } from "@/components/ui/index.js";
import { MessageRow } from "./MessageRow.js";
import { MessageToolbar } from "./MessageToolbar.js";
import { MessageEditor } from "./MessageEditor.js";
import { MessageAttachments } from "./MessageAttachments.js";
import { MessageEmbeds } from "./embeds/MessageEmbeds.js";
import { RemoveEmbedsDialog } from "./RemoveEmbedsDialog.js";
import { ImageViewer } from "./ImageViewer.js";
import { Reactions } from "./Reactions.js";
import { DayDivider, JumpToPresent, TextChannelStart, UnreadDivider } from "./ListMarkers.js";
import { DeleteMessageDialog, type DeleteTarget } from "./DeleteMessageDialog.js";
import { messageMenuEntries, shortcutFor, type MessageCapabilities } from "./messageActions.js";
import { buildListItems, firstUnreadAfter } from "./messageGroups.js";
import { renderMessage, type RenderedMessage } from "./renderMessage.js";
import { useScrollAnchor } from "./useScrollAnchor.js";
import { lastSeen, useChatUi } from "./chatUiStore.js";
import { useEmojiTooltip } from "./useEmojiTooltip.js";
import { formatClock } from "./time.js";

const EmojiPicker = lazy(() => import("@/components/EmojiPicker.js"));

/** Start loading older messages this close to the top. */
const LOAD_MORE_PX = 400;
const FLASH_MS = 1_600;

/** What's open on a message: its More menu, or the reaction picker. */
type Overlay =
  | { kind: "menu"; messageId: string; x: number; y: number; link: string | null; imageSrc: string | null }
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

export function MessageList() {
  const {
    messages, searchResults, members, channels, reactions, customEmojis, activeChannelId, hasMoreMessages, loadingMessages,
    loadMoreMessages, addReaction, removeReaction, editMessage, deleteMessage, suppressEmbeds, uploadFile, selectChannel,
  } = useChatStore(useShallow((s) => ({
    messages: s.messages, searchResults: s.searchResults, members: s.members, channels: s.channels,
    reactions: s.reactions, customEmojis: s.customEmojis, activeChannelId: s.activeChannelId,
    hasMoreMessages: s.hasMoreMessages, loadingMessages: s.loadingMessages, loadMoreMessages: s.loadMoreMessages,
    addReaction: s.addReaction, removeReaction: s.removeReaction, editMessage: s.editMessage,
    deleteMessage: s.deleteMessage, suppressEmbeds: s.suppressEmbeds, uploadFile: s.uploadFile, selectChannel: s.selectChannel,
  })));
  const self = useAuthStore((s) => s.user);
  const highlightOwnMessages = useUIStore((s) => s.highlightOwnMessages);
  const { editingId, startEditing, stopEditing, startReply, focusComposer } = useChatUi(useShallow((s) => ({
    editingId: s.editingId, startEditing: s.startEditing, stopEditing: s.stopEditing, startReply: s.startReply, focusComposer: s.focusComposer,
  })));

  const searching = searchResults !== null;
  const list = searchResults ?? messages;
  const channelName = channels.find((c) => c.id === activeChannelId)?.name ?? "";
  const channelNames = useMemo(() => new Map(channels.map((c) => [c.id, c.name])), [channels]);
  const membersById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const membersByName = useMemo(() => new Map(members.map((m) => [m.username, m])), [members]);
  const selfUsername = self?.username;
  const selfId = self?.id;

  // Rendering (twemoji, regexes) is the expensive part; keep it out of hover and keystroke renders.
  const rendered = useMemo(() => {
    const ctx = { customEmojis, apiBase: API_BASE, memberNames, selfUsername };
    return new Map(list.map((msg): [string, RenderedMessage] => [msg.id, renderMessage(msg.content, ctx)]));
  }, [list, customEmojis, memberNames, selfUsername]);

  const nameOf = useCallback((userId: string) => (
    membersById.get(userId)?.username ?? (userId === selfId ? (selfUsername ?? "You") : userId.slice(0, 8))
  ), [membersById, selfId, selfUsername]);

  // ── Reading state: unread divider, arrivals ──

  const [view, setView] = useState(() => openView(activeChannelId));
  if (view.channelId !== activeChannelId) setView(openView(activeChannelId));
  const entryUnreadId = useMemo(
    () => firstUnreadAfter(messages, view.entryLastSeen, selfId, view.shownAt),
    [messages, view.entryLastSeen, selfId, view.shownAt],
  );
  const unreadFromId = searching || view.cleared ? null : (entryUnreadId ?? view.liveUnreadId);

  const items = useMemo(() => buildListItems(list, {
    unreadFromId,
    grouped: !searching,
    forceHead: (m) => !!rendered.get(m.id)?.reply,
  }), [list, unreadFromId, searching, rendered]);

  // ── Scrolling ──

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const anchor = useScrollAnchor({
    scrollRef,
    contentRef,
    resetKey: `${activeChannelId}:${searching ? "search" : "chat"}:${searching ? searchResults?.[0]?.id ?? "" : ""}`,
    firstId: searching ? undefined : messages[0]?.id,
    lastId: searching ? undefined : messages[messages.length - 1]?.id,
  });
  const { atBottom } = anchor;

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
    const from = before ? messages.findIndex((m) => m.id === before) + 1 : messages.length - 1;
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
    const divider = scroller?.querySelector<HTMLElement>(".msg-divider-unread");
    if (!scroller || !divider) return;
    const top = divider.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (top < 0) scroller.scrollTop += top - 24;
  }, [entryUnreadId, view.channelId]);

  const newCount = useMemo(() => {
    if (!view.liveUnreadId) return 0;
    const from = messages.findIndex((m) => m.id === view.liveUnreadId);
    return from < 0 ? 0 : messages.slice(from).filter((m) => m.senderId !== selfId).length;
  }, [messages, view.liveUnreadId, selfId]);
  const liveUnread = messages.find((m) => m.id === view.liveUnreadId);

  // ── Hover, menus, editing ──

  const [hoverId, setHoverId] = useState<string | null>(null);
  /** The row focused from the keyboard: it shows its toolbar, so Tab reaches the actions. */
  const [keyboardId, setKeyboardId] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null);
  const [removingEmbeds, setRemovingEmbeds] = useState<string | null>(null);
  const removeEmbeds = useCallback((id: string, skipConfirm: boolean) => {
    if (skipConfirm) suppressEmbeds(id);
    else setRemovingEmbeds(id);
  }, [suppressEmbeds]);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pendingJump, setPendingJump] = useState<string | null>(null);
  const emojiTip = useEmojiTooltip();
  const tipId = useId();

  const byId = useMemo(() => new Map(list.map((m) => [m.id, m])), [list]);
  const capsFor = useCallback((msg: Message, extra?: { link?: string | null; imageSrc?: string | null }): MessageCapabilities => {
    const own = msg.senderId === selfId;
    return {
      canReact: !searching,
      canReply: !searching,
      canEdit: own && !searching,
      canDelete: own,
      hasText: msg.content.trim().length > 0,
      ...extra,
    };
  }, [selfId, searching]);

  const flash = useCallback((id: string) => {
    const el = rowElement(scrollRef.current, id);
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    setFlashId(id);
    setTimeout(() => setFlashId((current) => (current === id ? null : current)), FLASH_MS);
    return true;
  }, []);

  // A search result was opened: once its channel's messages are in, bring it into view.
  useEffect(() => {
    if (!pendingJump || searching) return;
    if (messages.some((m) => m.id === pendingJump)) {
      requestAnimationFrame(() => flash(pendingJump));
      setPendingJump(null);
    }
  }, [pendingJump, messages, searching, flash]);

  const act = useCallback((id: string, action: "react" | "reply" | "edit" | "copy" | "delete", anchorEl?: HTMLElement | null) => {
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
      case "reply":
        if (caps.canReply && activeChannelId) startReply({ channelId: activeChannelId, messageId: id, author: nameOf(msg.senderId), content: msg.content });
        return;
      case "edit":
        if (caps.canEdit) startEditing(id);
        return;
      case "copy":
        if (caps.hasText) navigator.clipboard.writeText(msg.content).catch(() => {});
        return;
      case "delete":
        if (!caps.canDelete) return;
        setDeleting({
          id, content: msg.content, createdAt: msg.createdAt, authorName: nameOf(msg.senderId),
          authorImage: membersById.get(msg.senderId)?.image ?? (msg.senderId === selfId ? self?.image : null),
          attachmentCount: msg.attachments?.length ?? 0,
        });
    }
  }, [byId, capsFor, activeChannelId, startReply, nameOf, startEditing, membersById, selfId, self?.image]);

  const onRowContextMenu = useCallback((e: MouseEvent<HTMLDivElement>, id: string) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const isImage = target instanceof HTMLImageElement && !target.classList.contains("emoji") && !target.classList.contains("custom-emoji");
    setOverlay({
      kind: "menu", messageId: id, x: e.clientX, y: e.clientY,
      link: target.closest("a")?.href ?? null,
      imageSrc: isImage ? target.src : null,
    });
  }, []);

  const onRowKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (e.target !== e.currentTarget) return;
    const row = e.currentTarget;
    const rows = () => [...(scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])];
    const move = (delta: number) => {
      const all = rows();
      const next = all[all.indexOf(row) + delta];
      if (next) {
        e.preventDefault();
        setFocusId(next.dataset.messageId ?? null);
        next.focus();
      }
    };
    if (e.key === "ArrowUp") return move(-1);
    if (e.key === "ArrowDown") return move(1);
    if (e.key === "Escape") {
      e.preventDefault();
      focusComposer();
      return;
    }
    const keyboard = row.matches(":focus-visible");
    const shortcut = keyboard || (e.key.toLowerCase() === "c" && (e.metaKey || e.ctrlKey)) ? shortcutFor(e, isMac) : null;
    if (shortcut === "copy" && window.getSelection()?.toString()) return;
    if (shortcut) {
      e.preventDefault();
      act(id, shortcut, null);
      return;
    }
    // Typing on a message you clicked goes to the composer.
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) focusComposer();
  }, [act, focusComposer]);

  const onReplyClick = useCallback((id: string) => {
    const msg = byId.get(id);
    const reply = msg && rendered.get(id)?.reply;
    if (!msg || !reply) return;
    // The quote holds the author and the first line; find the latest such message before this one.
    const index = messages.findIndex((m) => m.id === id);
    const author = membersByName.get(reply.author)?.userId;
    // Quotes defuse mentions with a word joiner; the original has none.
    const snippet = reply.text.replace(/\u2060/g, "").replace(/…$/, "");
    for (let i = index - 1; i >= 0; i--) {
      const candidate = messages[i];
      if (author && candidate.senderId !== author) continue;
      if (candidate.content.replace(/\s+/g, " ").includes(snippet.slice(0, 40))) {
        flash(candidate.id);
        return;
      }
    }
  }, [byId, rendered, messages, membersByName, flash]);

  const toolbarFor = overlay?.messageId ?? hoverId ?? keyboardId;

  const onRowFocusChange = useCallback((id: string, focused: boolean, e: FocusEvent<HTMLDivElement>) => {
    if (!focused) setKeyboardId((current) => (current === id ? null : current));
    else if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) setKeyboardId(id);
  }, []);
  const lastMessageId = list[list.length - 1]?.id;
  const rovingId = focusId && byId.has(focusId) ? focusId : lastMessageId;

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    for (const file of Array.from(e.dataTransfer.files)) uploadFile(file);
  }

  const showStart = !searching && !hasMoreMessages && !!activeChannelId;
  const overlayMsg = overlay ? byId.get(overlay.messageId) : undefined;

  return (
    <div className="msg-pane">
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
          {showStart && <TextChannelStart name={channelName} />}
          {loadingMessages && <div className="msg-loading"><Spinner size={16} label="Loading older messages" /></div>}
          {searching && list.length === 0 && <p className="msg-empty">No messages match.</p>}
          {items.map((item) => {
            if (item.kind === "day") return <DayDivider key={item.key} label={item.label} />;
            if (item.kind === "unread") return <UnreadDivider key={item.key} />;
            const msg = item.message;
            const body = rendered.get(msg.id)!;
            const own = msg.senderId === selfId;
            const sender = membersById.get(msg.senderId);
            const editing = editingId === msg.id;
            const groupReactions = reactions[msg.id] ?? [];
            const caps = capsFor(msg);
            const showToolbar = toolbarFor === msg.id && !editing;
            const hasBody = !!msg.content.trim() || !!body.reply;
            return (
              <MessageRow
                key={item.key}
                id={msg.id}
                head={item.head}
                authorName={nameOf(msg.senderId)}
                authorImage={sender?.image ?? (own ? self?.image : null)}
                createdAt={msg.createdAt}
                editedAt={msg.editedAt}
                html={hasBody ? body.html : ""}
                emojiOnly={body.emojiOnly}
                linkOnly={body.linkOnly}
                reply={body.reply}
                replyAuthorImage={body.reply ? membersByName.get(body.reply.author)?.image : null}
                mentionsMe={body.mentionsMe}
                own={own}
                channelLabel={searching ? (channelNames.get(msg.channelId) ?? "unknown") : null}
                active={overlay?.messageId === msg.id}
                flash={flashId === msg.id}
                fresh={!searching && new Date(msg.createdAt).getTime() > view.shownAt}
                focusTarget={msg.id === rovingId}
                editor={editing ? (
                  <MessageEditor
                    initialText={msg.content}
                    onSave={(text) => {
                      editMessage(msg.id, text);
                      stopEditing();
                    }}
                    onCancel={stopEditing}
                  />
                ) : undefined}
                extras={(
                  <>
                    {msg.attachments && msg.attachments.length > 0 && <MessageAttachments attachments={msg.attachments} />}
                    {(body.urls.length > 0 || !!msg.embeds?.length) && (
                      <MessageEmbeds
                        links={body.urls}
                        embeds={msg.embeds}
                        suppressed={msg.suppressEmbeds}
                        onRemove={own && !searching ? (skip) => removeEmbeds(msg.id, skip) : undefined}
                      />
                    )}
                    {groupReactions.length > 0 && (
                      <Reactions
                        reactions={groupReactions}
                        customEmojis={customEmojis}
                        selfId={selfId}
                        nameOf={nameOf}
                        onToggle={(emoji, reacted) => (reacted ? removeReaction(msg.id, emoji) : addReaction(msg.id, emoji))}
                        onAdd={caps.canReact ? (el) => act(msg.id, "react", el) : undefined}
                      />
                    )}
                  </>
                )}
                toolbar={showToolbar ? (
                  searching ? (
                    <div className="msg-toolbar" role="toolbar" aria-label="Result actions">
                      <IconButton
                        label="Jump to message"
                        icon={<CornerDownRight />}
                        size="sm"
                        onClick={() => {
                          setPendingJump(msg.id);
                          if (msg.channelId !== activeChannelId) selectChannel(msg.channelId);
                          else useChatStore.getState().clearSearch();
                        }}
                      />
                    </div>
                  ) : (
                    <MessageToolbar
                      caps={caps}
                      menuOpen={overlay?.kind === "menu" && overlay.messageId === msg.id}
                      onReact={(el) => act(msg.id, "react", el)}
                      onReply={() => act(msg.id, "reply")}
                      onEdit={() => act(msg.id, "edit")}
                      onMore={(el) => {
                        const rect = el.getBoundingClientRect();
                        setOverlay({ kind: "menu", messageId: msg.id, x: rect.right, y: rect.bottom + 4, link: null, imageSrc: null });
                      }}
                    />
                  )
                ) : undefined}
                onHover={setHoverId}
                onContextMenu={onRowContextMenu}
                onKeyDown={onRowKeyDown}
                onFocusChange={onRowFocusChange}
                onReplyClick={onReplyClick}
              />
            );
          })}
        </div>
      </div>

      {dragging && (
        <div className="msg-drop" aria-hidden="true">
          <Paperclip />
          <span>Drop to attach to {channelName}</span>
        </div>
      )}

      {!searching && !atBottom && (anchor.far || newCount > 0) && (
        <JumpToPresent
          newCount={newCount}
          since={liveUnread ? formatClock(liveUnread.createdAt) : null}
          onJump={() => anchor.scrollToBottom(!anchor.far)}
        />
      )}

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
          items={messageMenuEntries(capsFor(overlayMsg, { link: overlay.link, imageSrc: overlay.imageSrc }), {
            react: () => act(overlayMsg.id, "react", rowElement(scrollRef.current, overlayMsg.id)?.querySelector<HTMLElement>(".msg-toolbar button")),
            reply: () => act(overlayMsg.id, "reply"),
            edit: () => act(overlayMsg.id, "edit"),
            copyText: () => act(overlayMsg.id, "copy"),
            remove: () => act(overlayMsg.id, "delete"),
          })}
        />
      )}

      {overlay?.kind === "picker" && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      <RemoveEmbedsDialog
        open={removingEmbeds !== null}
        onCancel={() => setRemovingEmbeds(null)}
        onConfirm={() => {
          if (removingEmbeds) suppressEmbeds(removingEmbeds);
          setRemovingEmbeds(null);
        }}
      />

      <ImageViewer />

      <DeleteMessageDialog
        target={deleting}
        onCancel={() => setDeleting(null)}
        onConfirm={(id) => {
          deleteMessage(id);
          setDeleting(null);
        }}
      />
    </div>
  );
}
