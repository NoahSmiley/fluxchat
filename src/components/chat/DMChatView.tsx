import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Lock, Search, TriangleAlert, X } from "lucide-react";
import type { DMMessage, ForwardedMessage } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { isNotes, useDMStore } from "@/stores/dm/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useUIStore } from "@/stores/ui.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { Appear, Avatar, Button, ContextMenu, IconButton, Spinner, type AvatarStatus } from "@/components/ui/index.js";
import { ConversationHeader, SearchResultsBar } from "./ChatHeader.js";
import { Composer } from "./Composer.js";
import { MessageRow } from "./MessageRow.js";
import { profileTrigger } from "@/components/profile/cardStore.js";
import { MessageToolbar } from "./MessageToolbar.js";
import { ImageViewer } from "./ImageViewer.js";
import { ChannelStart, Divider } from "./ListMarkers.js";
import { messageMenuEntries, type MessageCapabilities } from "./messageActions.js";
import { buildListItems } from "./messageGroups.js";
import { renderMessageCached } from "./renderMessage.js";
import { useMessageWindow } from "./useMessageWindow.js";
import { useChatUi } from "./chatUiStore.js";
import { useSlideOnSearch, useSlideOnSwitch } from "./useSwitchMotion.js";
import { DMKeysGate } from "@/components/dm-keys/DMKeysGate.js";
import { DMVerify } from "@/components/dm-keys/DMVerify.js";
import { linkAt } from "./formatting/confirmLink.js";
import { AFTER_REPLACED, COPIED, DECRYPTION_FAILED, FROM_OLD_APP, KEY_UNAVAILABLE } from "@/lib/dm-keys/account.js";
import { ForwardDialog, openForwardFromDm } from "./forward/ForwardDialog.js";
import { forwardBody } from "./forward/forwardBody.js";
import { dmForward } from "./forward/forwardText.js";
import { ChatNotice } from "./pins/ChatNotice.js";

/** What shows in place of a DM no key opens: nothing there to forward. */
const UNREADABLE = new Set([KEY_UNAVAILABLE, DECRYPTION_FAILED, FROM_OLD_APP, COPIED, AFTER_REPLACED]);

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

/**
 * What a DM's row takes from the message besides its text: its id and time. The server can't read
 * a DM, so it can't have unfurled its links, attached files to it or edited it: embeds, attachments
 * or an edit time arriving with one were made up, and aren't shown. One object per message, so
 * memoized rows stay put.
 */
const rowMessages = new WeakMap<DMMessage, { id: string; createdAt: string; forward?: ForwardedMessage }>();
function rowMessage(msg: DMMessage, forward: ForwardedMessage | null): { id: string; createdAt: string; forward?: ForwardedMessage } {
  let row = rowMessages.get(msg);
  // A forward's text form shows as its frame (forwardText.ts), once the text is decrypted.
  if (!row || row.forward !== (forward ?? undefined)) {
    row = { id: msg.id, createdAt: msg.createdAt, ...(forward && { forward }) };
    rowMessages.set(msg, row);
  }
  return row;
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
  const { dmMessages, dmHasMore, loadingDMMessages, dmChannels, activeDMChannelId, decrypted, dmSearchResults, dmSearchQuery, dmError } =
    useDMStore(useShallow((s) => ({
      dmMessages: s.dmMessages, dmHasMore: s.dmHasMore, loadingDMMessages: s.loadingDMMessages, dmChannels: s.dmChannels,
      activeDMChannelId: s.activeDMChannelId, decrypted: s.decrypted, dmSearchResults: s.dmSearchResults,
      dmSearchQuery: s.dmSearchQuery, dmError: s.dmError,
    })));
  // The stores' actions never change, so they are read where they're used.
  const { sendDM, loadMoreDMMessages, searchDMMessages, clearDMSearch, clearDmError, retryEncryptionSetup } = useDMStore.getState();
  const { onlineUsers, userStatuses, customEmojis } = useChatStore(useShallow((s) => ({
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, customEmojis: s.customEmojis,
  })));
  const self = useAuthStore((s) => s.user);
  const highlightOwnMessages = useUIStore((s) => s.highlightOwnMessages);
  const { startReply, focusComposer } = useChatUi.getState();

  const dm = dmChannels.find((d) => d.id === activeDMChannelId);
  // When this conversation opened: what arrives after rises in. Another one opened slides in from
  // its side of the list (notes first, then by name, as DMSidebar lists them).
  const shownAt = useMemo(() => (activeDMChannelId ? Date.now() : 0), [activeDMChannelId]);
  const paneRef = useRef<HTMLDivElement>(null);
  useSlideOnSwitch(paneRef, activeDMChannelId, () => {
    const notes = dmChannels.find((d) => isNotes(d, self?.id));
    return [notes?.id ?? "", ...dmChannels.filter((d) => d !== notes).sort((a, b) => a.otherUser.username.localeCompare(b.otherUser.username)).map((d) => d.id)];
  });
  const other = dm?.otherUser;
  // Your notes to yourself (docs/E2EE.md, "Notes to yourself"): no presence, no code to compare.
  const notes = isNotes(dm, self?.id);
  const otherStatus = (other && (userStatuses[other.id] ?? (onlineUsers.has(other.id) ? "online" : "offline"))) || "offline";
  const searching = dmSearchResults !== null;
  useSlideOnSearch(paneRef, searching);
  const list = dmSearchResults ?? dmMessages;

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
    () => new Map(list.map((msg) => {
      const forward = dmForward(msg, textOf(msg));
      return [msg.id, forward ? forwardBody(forward, renderCtx) : renderMessageCached(msg, textOf(msg), renderCtx)];
    })),
    [list, textOf, renderCtx],
  );

  const items = useMemo(() => buildListItems(list, {
    grouped: !searching,
    forceHead: (m) => !!rendered.get(m.id)?.reply,
  }), [list, searching, rendered]);

  const [hoverId, setHoverId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; link: string | null; linkMasked?: boolean } | null>(null);
  const lastMessageId = list[list.length - 1]?.id;

  // Only the rows near the view are mounted.
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const anchor = useMessageWindow({
    scrollRef,
    contentRef,
    items,
    // A row's height follows its message (its object), its text (decrypted or not) and its place
    // in a group.
    sigOf: (i) => {
      const item = items[i];
      return item.kind === "message" ? [textOf(item.message), item.head] : [];
    },
    sigDeps: [items, textOf],
    resetKey: `${activeDMChannelId}:${searching ? `search:${dmSearchQuery}` : "chat"}`,
    enabled: !searching,
    keep: [menu?.id, lastMessageId],
  });

  const caps = (msg: DMMessage, link: string | null = null, linkMasked = false): MessageCapabilities => ({
    canReact: false, canReply: !searching, canEdit: false, canDelete: false,
    // A sticker has no text to copy.
    hasText: textOf(msg).trim().length > 0 && !rendered.get(msg.id)?.sticker, link, linkMasked,
    // Forwarding: what this computer has read of it, so not before it's decrypted, nor what no key opens.
    canForward: msg.id in decrypted && !UNREADABLE.has(decrypted[msg.id]),
  });

  const reply_ = (msg: DMMessage) => {
    if (activeDMChannelId) startReply({ channelId: activeDMChannelId, messageId: msg.id, author: nameOf(msg.senderId), content: textOf(msg) });
  };

  const byId = useMemo(() => new Map(list.map((m) => [m.id, m])), [list]);
  const menuMsg = menu ? byId.get(menu.id) : undefined;

  // Rows are memoized (MessageRow): their callbacks never change and reach the latest state here.
  const latest = useRef({ byId, reply_ });
  useLayoutEffect(() => {
    latest.current = { byId, reply_ };
  });
  const onRowContextMenu = useCallback((e: MouseEvent<HTMLDivElement>, id: string) => {
    e.preventDefault();
    setMenu({ id, x: e.clientX, y: e.clientY, ...linkAt(e.target as HTMLElement) });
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
        icon={other ? (
          // Their card (the account's: direct messages keep usernames), as from a message's avatar;
          // in your notes, your own, with no presence on the avatar.
          <button type="button" className="profile-trigger" tabIndex={-1} {...profileTrigger(other.id, "account", { side: "bottom", align: "start" })}>
            <Avatar name={other.username} src={other.image} size={24} status={notes ? null : otherStatus as AvatarStatus} decorative />
          </button>
        ) : null}
        title={<span>{other?.username}</span>}
        topic={notes ? "Notes to yourself" : STATUS_LABELS[otherStatus]}
        actions={<><DMVerify dm={dm} /><DMSearch active={searching} onSearch={searchDMMessages} onClear={clearDMSearch} /></>}
      />
      <Appear show={searching}>{searching && (
        <SearchResultsBar count={dmSearchResults.length} description={[`"${dmSearchQuery}"`]} onClear={clearDMSearch} />
      )}</Appear>

      <div ref={paneRef} className="msg-pane">
        <div
          ref={scrollRef}
          className="msg-scroll"
          data-highlight-own={highlightOwnMessages || undefined}
          role="list"
          aria-label={notes ? "Notes to yourself" : other ? `Messages with ${other.username}` : "Messages"}
          onScroll={() => {
            anchor.onScroll();
            const el = scrollRef.current;
            if (el && !searching && el.scrollTop < LOAD_MORE_PX && dmHasMore && !loadingDMMessages) loadMoreDMMessages();
          }}
        >
          <div ref={contentRef} className="msg-content">
            {!searching && !dmHasMore && other && (
              <ChannelStart
                icon={(
                  <button type="button" className="profile-trigger" tabIndex={-1} aria-label={`${other.username}'s profile`} {...profileTrigger(other.id, "account")}>
                    <Avatar name={other.username} src={other.image} size={64} decorative />
                  </button>
                )}
                title={other.username}
                description={notes ? (
                  <>Your notes to yourself. Only your computers can read them, on every computer you sign in on.
                    <span className="msg-start-note"><Lock aria-hidden="true" /> End-to-end encrypted</span>
                  </>
                ) : (
                  <>This is the beginning of your direct messages with {other.username}.
                    <span className="msg-start-note"><Lock aria-hidden="true" /> End-to-end encrypted</span>
                  </>
                )}
              />
            )}
            {loadingDMMessages && <div className="msg-loading"><Spinner size={16} label="Loading older messages" /></div>}
            {searching && list.length === 0 && <p className="msg-empty">No messages match.</p>}
            {anchor.entries.map((entry) => {
              // Rows out of the window: a spacer exactly as tall as they are.
              if ("space" in entry) return <div key={entry.key} style={{ height: entry.space }} aria-hidden="true" />;
              const item = items[entry.index];
              if (item.kind === "day") return <Divider key={item.key} label={item.label} />;
              if (item.kind !== "message") return null;
              const msg = item.message;
              const body = rendered.get(msg.id)!;
              const own = msg.senderId === self?.id;
              return (
                <MessageRow
                  key={item.key}
                  message={rowMessage(msg, dmForward(msg, textOf(msg)))}
                  dm
                  body={body}
                  head={item.head}
                  authorId={msg.senderId}
                  authorName={nameOf(msg.senderId)}
                  authorImage={imageOf(msg.senderId)}
                  replyAuthorImage={body.reply ? imageOf(body.reply.author === self?.username ? self.id : other?.id ?? "") : null}
                  mentionsMe={body.mentionsMe && !own}
                  own={own}
                  active={menu?.id === msg.id}
                  focusTarget={msg.id === lastMessageId}
                  // Arrived while you were here: it rises in, once (not again when it scrolls back in).
                  fresh={!searching && new Date(msg.createdAt).getTime() > shownAt && !anchor.isRemount(msg.id)}
                  toolbar={(menu?.id ?? hoverId) === msg.id ? (
                    <MessageToolbar
                      caps={caps(msg)}
                      menuOpen={menu?.id === msg.id}
                      onReply={() => reply_(msg)}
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
        <ChatNotice />
      </div>

      {dmError && (
        <div className="dm-error" role="alert">
          <TriangleAlert aria-hidden="true" />
          <span className="dm-error-text">{dmError}</span>
          <Button size="sm" variant="ghost" onClick={clearDmError}>Dismiss</Button>
          <Button size="sm" variant="secondary" onClick={retryEncryptionSetup}>Retry</Button>
        </div>
      )}

      <DMKeysGate dm={dm}>
        <Composer
          draftKey={activeDMChannelId}
          placeholder={notes ? "Note to yourself" : other ? `Message @${other.username}` : "Message"}
          onSend={async (text) => {
            await sendDM(text);
            if (useDMStore.getState().dmError) return false;
          }}
          expressions={{ where: "dm" }}
          memberNames={memberNames}
        />
      </DMKeysGate>

      {menu && menuMsg && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          aria-label="Message actions"
          onClose={() => setMenu(null)}
          items={messageMenuEntries(caps(menuMsg, menu.link, menu.linkMasked), {
            reply: () => reply_(menuMsg),
            copyText: () => { navigator.clipboard.writeText(textOf(menuMsg)).catch(() => {}); },
            forward: () => openForwardFromDm(menuMsg, textOf(menuMsg)),
          })}
        />
      )}

      <ImageViewer />
      <ForwardDialog />
    </div>
  );
}
