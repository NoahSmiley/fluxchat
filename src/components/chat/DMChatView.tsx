import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Lock, Search, TriangleAlert, X } from "lucide-react";
import type { DMMessage } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useUIStore } from "@/stores/ui.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { Avatar, Button, ContextMenu, IconButton, Spinner, type AvatarStatus } from "@/components/ui/index.js";
import { ConversationHeader, SearchResultsBar } from "./ChatHeader.js";
import { Composer } from "./Composer.js";
import { ReplyBar } from "./ComposerParts.js";
import { DirectMessage } from "./DirectMessage.js";
import { MessageToolbar } from "./MessageToolbar.js";
import { ImageViewer } from "./ImageViewer.js";
import { ChannelStart, DayDivider } from "./ListMarkers.js";
import { messageMenuEntries, type MessageCapabilities } from "./messageActions.js";
import { buildListItems } from "./messageGroups.js";
import { composeReply, renderMessageCached } from "./renderMessage.js";
import { useScrollAnchor } from "./useScrollAnchor.js";
import { useChatUi } from "./chatUiStore.js";

const LOAD_MORE_PX = 400;
const STATUS_LABELS: Record<string, string> = { online: "Online", idle: "Idle", dnd: "Do not disturb", offline: "Offline", invisible: "Offline" };

/**
 * Text to show before a message is decrypted. DMs from before end-to-end encryption
 * were stored as plain base64, which this recovers.
 */
function undecryptedText(ciphertext: string): string {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(ciphertext), (c) => c.charCodeAt(0)));
  } catch {
    return "[encrypted message]";
  }
}

/** DM search: a compact field in the header; Enter searches, the X clears. */
function DMSearch({ active, onSearch, onClear }: { active: boolean; onSearch: (q: string) => void; onClear: () => void }) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <form
      className="search-bar"
      data-expanded={active || draft.length > 0 || undefined}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (draft.trim()) onSearch(draft.trim());
      }}
      onMouseDown={(e) => {
        if (e.target instanceof HTMLInputElement) return;
        e.preventDefault();
        inputRef.current?.focus();
      }}
    >
      <Search className="search-bar-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        className="search-bar-input"
        placeholder="Search"
        aria-label="Search this conversation"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      {(active || draft) && (
        <IconButton
          label="Clear search"
          icon={<X />}
          size="sm"
          className="search-bar-clear"
          tabIndex={-1}
          onClick={() => {
            setDraft("");
            onClear();
          }}
        />
      )}
    </form>
  );
}

export function DMChatView() {
  const {
    dmMessages, sendDM, loadMoreDMMessages, dmHasMore, loadingDMMessages, dmChannels, activeDMChannelId, decrypted,
    searchDMMessages, dmSearchResults, dmSearchQuery, clearDMSearch, dmError, clearDmError, retryEncryptionSetup,
  } = useDMStore(useShallow((s) => ({
    dmMessages: s.dmMessages, sendDM: s.sendDM, loadMoreDMMessages: s.loadMoreDMMessages,
    dmHasMore: s.dmHasMore, loadingDMMessages: s.loadingDMMessages, dmChannels: s.dmChannels,
    activeDMChannelId: s.activeDMChannelId, decrypted: s.decrypted,
    searchDMMessages: s.searchDMMessages, dmSearchResults: s.dmSearchResults,
    dmSearchQuery: s.dmSearchQuery, clearDMSearch: s.clearDMSearch,
    dmError: s.dmError, clearDmError: s.clearDmError, retryEncryptionSetup: s.retryEncryptionSetup,
  })));
  const { onlineUsers, userStatuses, customEmojis } = useChatStore(useShallow((s) => ({
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, customEmojis: s.customEmojis,
  })));
  const self = useAuthStore((s) => s.user);
  const { spellcheck, setSpellcheck, showSendButton, setShowSendButton, highlightOwnMessages } = useUIStore(useShallow((s) => ({
    spellcheck: s.spellcheck, setSpellcheck: s.setSpellcheck, showSendButton: s.showSendButton,
    setShowSendButton: s.setShowSendButton, highlightOwnMessages: s.highlightOwnMessages,
  })));
  const { reply, replyPing, focusTick, startReply, cancelReply, setReplyPing, focusComposer } = useChatUi(useShallow((s) => ({
    reply: s.reply, replyPing: s.replyPing, focusTick: s.focusTick, startReply: s.startReply,
    cancelReply: s.cancelReply, setReplyPing: s.setReplyPing, focusComposer: s.focusComposer,
  })));

  const dm = dmChannels.find((d) => d.id === activeDMChannelId);
  const other = dm?.otherUser;
  const otherStatus = (other && (userStatuses[other.id] ?? (onlineUsers.has(other.id) ? "online" : "offline"))) || "offline";
  const searching = dmSearchResults !== null;
  const list = dmSearchResults ?? dmMessages;
  const replying = reply && reply.channelId === activeDMChannelId ? reply : null;

  const textOf = useCallback((msg: DMMessage) => decrypted[msg.id] ?? undecryptedText(msg.ciphertext), [decrypted]);
  const nameOf = useCallback((senderId: string) => (
    senderId === self?.id ? (self?.username ?? "You") : (other?.id === senderId ? other.username : senderId.slice(0, 8))
  ), [self, other]);
  const imageOf = (senderId: string) => (senderId === self?.id ? self?.image : other?.image);
  const memberNames = useMemo(() => new Set([self?.username, other?.username].filter((n): n is string => !!n)), [self?.username, other?.username]);

  // Each message is rendered once (renderMessageCached): a new message, a page of older ones or a
  // late decryption renders only those.
  const renderCtx = useMemo(() => ({ customEmojis, apiBase: API_BASE, memberNames, selfUsername: self?.username }), [customEmojis, memberNames, self?.username]);
  const rendered = useMemo(
    () => new Map(list.map((msg) => [msg.id, renderMessageCached(msg, textOf(msg), renderCtx)])),
    [list, textOf, renderCtx],
  );

  const items = useMemo(() => buildListItems(list, {
    grouped: !searching,
    forceHead: (m) => !!rendered.get(m.id)?.reply,
  }), [list, searching, rendered]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const anchor = useScrollAnchor({
    scrollRef,
    contentRef,
    resetKey: `${activeDMChannelId}:${searching ? `search:${dmSearchQuery}` : "chat"}`,
    firstId: searching ? undefined : dmMessages[0]?.id,
    lastId: searching ? undefined : dmMessages[dmMessages.length - 1]?.id,
  });

  const [hoverId, setHoverId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; link: string | null } | null>(null);

  const caps = (msg: DMMessage, link: string | null = null): MessageCapabilities => ({
    canReact: false, canReply: !searching, canEdit: false, canDelete: false, hasText: textOf(msg).trim().length > 0, link,
  });

  const reply_ = (msg: DMMessage) => {
    if (activeDMChannelId) startReply({ channelId: activeDMChannelId, messageId: msg.id, author: nameOf(msg.senderId), content: textOf(msg) });
  };

  const byId = useMemo(() => new Map(list.map((m) => [m.id, m])), [list]);
  const menuMsg = menu ? byId.get(menu.id) : undefined;

  // Rows are memoized (DirectMessage): their callbacks never change and reach the latest state here.
  const latest = useRef({ byId, reply_ });
  useLayoutEffect(() => {
    latest.current = { byId, reply_ };
  });
  const onRowContextMenu = useCallback((e: MouseEvent<HTMLDivElement>, id: string) => {
    e.preventDefault();
    setMenu({ id, x: e.clientX, y: e.clientY, link: (e.target as HTMLElement).closest("a")?.href ?? null });
  }, []);
  const onRowKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (e.key === "Escape") focusComposer();
    else if (e.key.toLowerCase() === "r" && e.currentTarget.matches(":focus-visible")) {
      e.preventDefault();
      const msg = latest.current.byId.get(id);
      if (msg) latest.current.reply_(msg);
    }
  }, [focusComposer]);

  return (
    <div className="chat-view">
      <ConversationHeader
        icon={other ? <Avatar name={other.username} src={other.image} size={24} status={otherStatus as AvatarStatus} decorative /> : null}
        title={<span>{other?.username}</span>}
        topic={STATUS_LABELS[otherStatus]}
        actions={<DMSearch active={searching} onSearch={searchDMMessages} onClear={clearDMSearch} />}
      />
      {searching && (
        <SearchResultsBar count={dmSearchResults.length} description={[`"${dmSearchQuery}"`]} onClear={clearDMSearch} />
      )}

      <div className="msg-pane">
        <div
          ref={scrollRef}
          className="msg-scroll"
          data-highlight-own={highlightOwnMessages || undefined}
          role="list"
          aria-label={other ? `Messages with ${other.username}` : "Messages"}
          onScroll={() => {
            anchor.onScroll();
            const el = scrollRef.current;
            if (el && !searching && el.scrollTop < LOAD_MORE_PX && dmHasMore && !loadingDMMessages) loadMoreDMMessages();
          }}
        >
          <div ref={contentRef} className="msg-content">
            {!searching && !dmHasMore && other && (
              <ChannelStart
                icon={<Avatar name={other.username} src={other.image} size={64} decorative />}
                title={other.username}
                description={(
                  <>This is the beginning of your direct messages with {other.username}.
                    <span className="msg-start-note"><Lock aria-hidden="true" /> End-to-end encrypted</span>
                  </>
                )}
              />
            )}
            {loadingDMMessages && <div className="msg-loading"><Spinner size={16} label="Loading older messages" /></div>}
            {searching && list.length === 0 && <p className="msg-empty">No messages match.</p>}
            {items.map((item) => {
              if (item.kind === "day") return <DayDivider key={item.key} label={item.label} />;
              if (item.kind !== "message") return null;
              const msg = item.message;
              const body = rendered.get(msg.id)!;
              const own = msg.senderId === self?.id;
              return (
                <DirectMessage
                  key={item.key}
                  message={msg}
                  body={body}
                  head={item.head}
                  authorName={nameOf(msg.senderId)}
                  authorImage={imageOf(msg.senderId)}
                  replyAuthorImage={body.reply ? imageOf(body.reply.author === self?.username ? self.id : other?.id ?? "") : null}
                  own={own}
                  active={menu?.id === msg.id}
                  focusTarget={msg.id === list[list.length - 1]?.id}
                  toolbar={(menu?.id ?? hoverId) === msg.id ? (
                    <MessageToolbar
                      caps={caps(msg)}
                      menuOpen={menu?.id === msg.id}
                      onReact={() => {}}
                      onReply={() => reply_(msg)}
                      onEdit={() => {}}
                      onMore={(el) => {
                        const rect = el.getBoundingClientRect();
                        setMenu({ id: msg.id, x: rect.right, y: rect.bottom + 4, link: null });
                      }}
                    />
                  ) : undefined}
                  onHover={setHoverId}
                  onContextMenu={onRowContextMenu}
                  onKeyDown={onRowKeyDown}
                />
              );
            })}
          </div>
        </div>
      </div>

      {dmError && (
        <div className="dm-error" role="alert">
          <TriangleAlert aria-hidden="true" />
          <span className="dm-error-text">{dmError}</span>
          <Button size="sm" variant="ghost" onClick={clearDmError}>Dismiss</Button>
          <Button size="sm" variant="secondary" onClick={retryEncryptionSetup}>Retry</Button>
        </div>
      )}

      <Composer
        draftKey={activeDMChannelId}
        placeholder={other ? `Message @${other.username}` : "Message"}
        onSend={async (text) => {
          const content = replying ? composeReply(replying.author, replying.content, text, replyPing, memberNames) : text;
          await sendDM(content);
          if (useDMStore.getState().dmError) return false;
          if (replying) cancelReply();
        }}
        customEmojis={customEmojis}
        onEscape={() => {
          if (!replying) return false;
          cancelReply();
          return true;
        }}
        focusTick={focusTick}
        top={replying && (
          <ReplyBar author={replying.author} content={replying.content} ping={replyPing} onPingChange={setReplyPing} onCancel={cancelReply} />
        )}
        spellcheck={spellcheck}
        showSendButton={showSendButton}
        onSpellcheckChange={setSpellcheck}
        onShowSendButtonChange={setShowSendButton}
      />

      {menu && menuMsg && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          aria-label="Message actions"
          onClose={() => setMenu(null)}
          items={messageMenuEntries(caps(menuMsg, menu.link), {
            react: () => {},
            reply: () => reply_(menuMsg),
            edit: () => {},
            copyText: () => { navigator.clipboard.writeText(textOf(menuMsg)).catch(() => {}); },
            remove: () => {},
          })}
        />
      )}

      <ImageViewer />
    </div>
  );
}
