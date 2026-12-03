import { useEffect, useMemo, useRef, useState } from "react";
import { Hash } from "lucide-react";
import type { CustomEmoji, MemberWithUser, Message, SessionUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { onStateUpdate, sendCommand } from "@/lib/broadcast.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { ConversationHeader } from "@/components/chat/ChatHeader.js";
import { Composer } from "@/components/chat/Composer.js";
import { MessageRow } from "@/components/chat/MessageRow.js";
import { MessageAttachments } from "@/components/chat/MessageAttachments.js";
import { DayDivider } from "@/components/chat/ListMarkers.js";
import { buildListItems } from "@/components/chat/messageGroups.js";
import { renderMessage } from "@/components/chat/renderMessage.js";
import { useScrollAnchor } from "@/components/chat/useScrollAnchor.js";
import { useUIStore } from "@/stores/ui.js";

/** Who's who, for names and avatars: the pop-out has no store of its own, so it asks the server once. */
interface Directory {
  self: SessionUser | null;
  members: MemberWithUser[];
  customEmojis: CustomEmoji[];
}

function useDirectory(): Directory {
  const [directory, setDirectory] = useState<Directory>({ self: null, members: [], customEmojis: [] });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [self, servers] = await Promise.all([api.getSession().catch(() => null), api.getServers().catch(() => [])]);
      const per = await Promise.all(servers.map((s) => Promise.all([
        api.getServerMembers(s.id).catch(() => []),
        api.getCustomEmojis(s.id).catch(() => []),
      ])));
      if (cancelled) return;
      setDirectory({ self, members: per.flatMap(([m]) => m), customEmojis: per.flatMap(([, e]) => e) });
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return directory;
}

/** The open channel in its own window: the same list and composer, mirrored from the main window. */
export function PopoutChatView({ initial }: { initial?: { messages: Message[]; channelName: string | null; directory: Directory } } = {}) {
  const [messages, setMessages] = useState<Message[]>(initial?.messages ?? []);
  const [channelName, setChannelName] = useState<string | null>(initial?.channelName ?? null);
  const fetched = useDirectory();
  const { self, members, customEmojis } = initial?.directory ?? fetched;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const ui = useUIStore();

  useEffect(() => {
    if (initial) return;
    const stopListening = onStateUpdate((message) => {
      if (message.type !== "chat-state") return;
      setMessages(message.messages);
      setChannelName(message.channelName);
    });
    sendCommand({ type: "request-state" });
    return stopListening;
  }, [initial]);

  const membersById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const rendered = useMemo(() => {
    const ctx = { customEmojis, apiBase: API_BASE, memberNames, selfUsername: self?.username };
    return new Map(messages.map((m) => [m.id, renderMessage(m.content, ctx)]));
  }, [messages, customEmojis, memberNames, self?.username]);
  const items = useMemo(() => buildListItems(messages, { forceHead: (m) => !!rendered.get(m.id)?.reply }), [messages, rendered]);

  const anchor = useScrollAnchor({
    scrollRef,
    contentRef,
    resetKey: channelName ?? "",
    firstId: messages[0]?.id,
    lastId: messages[messages.length - 1]?.id,
  });

  const nameOf = (id: string) => membersById.get(id)?.username ?? (id === self?.id ? self.username : id.slice(0, 8));

  return (
    <div className="popout-chat-view chat-view">
      <ConversationHeader icon={<Hash />} title={channelName ?? "Chat"} />
      <div className="msg-pane">
        <div ref={scrollRef} className="msg-scroll" role="list" aria-label={`Messages in #${channelName ?? ""}`} onScroll={anchor.onScroll}>
          <div ref={contentRef} className="msg-content">
            {items.map((item) => {
              if (item.kind === "day") return <DayDivider key={item.key} label={item.label} />;
              if (item.kind !== "message") return null;
              const msg = item.message;
              const body = rendered.get(msg.id)!;
              return (
                <MessageRow
                  key={item.key}
                  id={msg.id}
                  head={item.head}
                  authorName={nameOf(msg.senderId)}
                  authorImage={membersById.get(msg.senderId)?.image}
                  createdAt={msg.createdAt}
                  editedAt={msg.editedAt}
                  html={msg.content.trim() ? body.html : ""}
                  emojiOnly={body.emojiOnly}
                  reply={body.reply}
                  mentionsMe={body.mentionsMe}
                  own={msg.senderId === self?.id}
                  focusTarget={msg.id === messages[messages.length - 1]?.id}
                  extras={msg.attachments && msg.attachments.length > 0 ? <MessageAttachments attachments={msg.attachments} /> : undefined}
                />
              );
            })}
          </div>
        </div>
      </div>
      <Composer
        draftKey={channelName}
        placeholder={channelName ? `Message #${channelName}` : "Message"}
        onSend={(content) => sendCommand({ type: "send-message", content })}
        customEmojis={customEmojis}
        mentionables={members.filter((m) => m.userId !== self?.id).map((m) => ({ userId: m.userId, username: m.username, image: m.image }))}
        spellcheck={ui.spellcheck}
        showSendButton={ui.showSendButton}
        onSpellcheckChange={ui.setSpellcheck}
        onShowSendButtonChange={ui.setShowSendButton}
      />
    </div>
  );
}
