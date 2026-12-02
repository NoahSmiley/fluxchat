import { useState, useRef, useEffect, useMemo, type FormEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DMMessage, MemberWithUser, SessionUser } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { avatarColor, ringClass, ringGradientStyle, bannerBackground } from "@/lib/avatarColor.js";
import { Linkified } from "./Linkified.js";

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

function DMMessageRow({ msg, isOwn, self, other, member, text }: {
  msg: DMMessage;
  isOwn: boolean;
  self: SessionUser | null;
  other: { username: string; image: string | null } | undefined;
  member: MemberWithUser | undefined;
  text: string;
}) {
  const name = isOwn ? (self?.username ?? "You") : (other?.username ?? msg.senderId.slice(0, 8));
  const image = isOwn ? self?.image : other?.image;
  const ringStyle = isOwn ? self?.ringStyle : member?.ringStyle;
  const ringPatternSeed = (isOwn ? self?.ringPatternSeed : member?.ringPatternSeed) ?? null;
  const color = avatarColor(name);

  return (
    <div className={`message ${isOwn ? "own" : ""}`}>
      <div
        className={`message-avatar-ring ${ringClass(ringStyle, isOwn ? self?.ringSpin : member?.ringSpin, member?.role, false, ringPatternSeed)}`}
        style={{ "--ring-color": color, ...ringGradientStyle(ringPatternSeed, ringStyle) } as React.CSSProperties}
      >
        <div className="message-avatar">
          {image ? (
            <img src={image} alt={name} className="avatar-img" />
          ) : (
            <div className="avatar-fallback" style={{ background: color }}>{name.charAt(0).toUpperCase()}</div>
          )}
        </div>
      </div>
      <div className="message-content">
        <div className="message-header">
          <span className="message-sender">{name}</span>
          <span className="message-time">{new Date(msg.createdAt).toLocaleTimeString()}</span>
        </div>
        <div className="message-body"><Linkified text={text} /></div>
      </div>
    </div>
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
  const { onlineUsers, userStatuses, members } = useChatStore(useShallow((s) => ({
    onlineUsers: s.onlineUsers, userStatuses: s.userStatuses, members: s.members,
  })));
  const self = useAuthStore((s) => s.user);
  const [draft, setDraft] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const dm = dmChannels.find((d) => d.id === activeDMChannelId);
  const membersById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);
  const otherMember = dm && membersById.get(dm.otherUser.id);
  const banner = bannerBackground(otherMember?.bannerCss, otherMember?.bannerPatternSeed);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [dmMessages]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!draft.trim()) return;
    await sendDM(draft);
    if (!useDMStore.getState().dmError) setDraft("");
  }

  function search(e: FormEvent) {
    e.preventDefault();
    if (searchDraft.trim()) searchDMMessages(searchDraft.trim());
  }

  return (
    <div className="chat-view">
      {banner && <div className="dm-banner-strip" style={{ background: banner }} />}
      <div className="chat-header">
        <span className="dm-chat-title">
          {dm && (
            <>
              <span className={`status-dot ${userStatuses[dm.otherUser.id] ?? (onlineUsers.has(dm.otherUser.id) ? "online" : "offline")}`} />
              {dm.otherUser.username}
            </>
          )}
        </span>
        <div className="chat-header-actions">
          <form className="search-bar" onSubmit={search}>
            <input type="text" placeholder="Search..." value={searchDraft} onChange={(e) => setSearchDraft(e.target.value)} />
            {dmSearchResults && (
              <button type="button" className="btn-small" onClick={() => { clearDMSearch(); setSearchDraft(""); }}>
                Clear
              </button>
            )}
          </form>
        </div>
      </div>

      {dmSearchResults && (
        <div className="search-results-banner">
          {dmSearchResults.length} result{dmSearchResults.length !== 1 ? "s" : ""} for &quot;{dmSearchQuery}&quot;
        </div>
      )}

      <div
        className="messages-container"
        ref={containerRef}
        onScroll={() => {
          if (containerRef.current?.scrollTop === 0 && dmHasMore && !loadingDMMessages) loadMoreDMMessages();
        }}
      >
        {loadingDMMessages && <div className="loading-messages">Loading...</div>}
        {(dmSearchResults ?? dmMessages).map((msg) => (
          <DMMessageRow
            key={msg.id}
            msg={msg}
            isOwn={msg.senderId === self?.id}
            self={self}
            other={dm?.otherUser}
            member={membersById.get(msg.senderId)}
            text={decrypted[msg.id] ?? undecryptedText(msg.ciphertext)}
          />
        ))}
        <div ref={endRef} />
      </div>

      {dmError && (
        <div className="dm-encryption-error">
          <span>{dmError}</span>
          <button onClick={retryEncryptionSetup}>Retry</button>
          <button onClick={clearDmError}>Dismiss</button>
        </div>
      )}
      <div className="message-input-wrapper">
        <form className="message-input-form" onSubmit={send}>
          <input
            type="text"
            className="message-input"
            placeholder={dm ? `Message @${dm.otherUser.username}` : "Type a message..."}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
          />
          <button type="submit" className="btn-send" disabled={!draft.trim()}>Send</button>
        </form>
      </div>
    </div>
  );
}
