import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { gateway } from "@/lib/ws.js";
import { Composer, type Mentionable } from "./Composer.js";
import { ReplyBar, UploadChips } from "./ComposerParts.js";
import { TypingIndicator } from "./TypingIndicator.js";
import { useChatUi } from "./chatUiStore.js";
import { composeReply } from "./renderMessage.js";

/** typing_start goes out at most this often while you type; the server times it out on its own. */
const TYPING_RESEND_MS = 2_500;
const TYPING_IDLE_MS = 3_000;

/** The composer for a text channel: replies, uploads, mentions, typing. */
export function MessageInput() {
  const {
    activeChannelId, channelName, members, userStatuses, onlineUsers, customEmojis, pendingAttachments, uploadProgress,
    sendMessage, uploadFile, removePendingAttachment,
  } = useChatStore(useShallow((s) => ({
    activeChannelId: s.activeChannelId,
    channelName: s.channels.find((c) => c.id === s.activeChannelId)?.name,
    members: s.members, userStatuses: s.userStatuses, onlineUsers: s.onlineUsers, customEmojis: s.customEmojis,
    pendingAttachments: s.pendingAttachments, uploadProgress: s.uploadProgress,
    sendMessage: s.sendMessage, uploadFile: s.uploadFile, removePendingAttachment: s.removePendingAttachment,
  })));
  const self = useAuthStore((s) => s.user);
  const { spellcheck, setSpellcheck, showSendButton, setShowSendButton } = useUIStore(useShallow((s) => ({
    spellcheck: s.spellcheck, setSpellcheck: s.setSpellcheck, showSendButton: s.showSendButton, setShowSendButton: s.setShowSendButton,
  })));
  const { reply, replyPing, focusTick, cancelReply, setReplyPing, startEditing } = useChatUi(useShallow((s) => ({
    reply: s.reply, replyPing: s.replyPing, focusTick: s.focusTick,
    cancelReply: s.cancelReply, setReplyPing: s.setReplyPing, startEditing: s.startEditing,
  })));
  const replying = reply && reply.channelId === activeChannelId ? reply : null;

  const typingSentAt = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const mentionables = useMemo((): Mentionable[] => members
    .filter((m) => m.userId !== self?.id)
    .map((m) => ({
      userId: m.userId,
      username: m.username,
      image: m.image,
      status: userStatuses[m.userId] ?? (onlineUsers.has(m.userId) ? "online" : "offline"),
    })), [members, self?.id, userStatuses, onlineUsers]);

  function stopTyping() {
    clearTimeout(typingTimer.current);
    if (typingSentAt.current && activeChannelId) gateway.send({ type: "typing_stop", channelId: activeChannelId });
    typingSentAt.current = 0;
  }

  function typing() {
    if (!activeChannelId) return;
    if (Date.now() - typingSentAt.current > TYPING_RESEND_MS) {
      gateway.send({ type: "typing_start", channelId: activeChannelId });
      typingSentAt.current = Date.now();
    }
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  }

  return (
    <Composer
      draftKey={activeChannelId}
      placeholder={channelName ? `Message #${channelName}` : "Message"}
      onSend={(text) => {
        const content = replying && self ? composeReply(replying.author, replying.content, text, replyPing, memberNames) : text;
        sendMessage(content);
        if (replying) cancelReply();
      }}
      hasAttachments={pendingAttachments.length > 0}
      onAttach={(files) => files.forEach((file) => uploadFile(file))}
      mentionables={mentionables}
      customEmojis={customEmojis}
      onTyping={typing}
      onStopTyping={stopTyping}
      onEditLast={() => {
        const { messages } = useChatStore.getState();
        const last = [...messages].reverse().find((m) => m.senderId === self?.id);
        if (!last) return false;
        startEditing(last.id);
        return true;
      }}
      onEscape={() => {
        if (!replying) return false;
        cancelReply();
        return true;
      }}
      focusTick={focusTick}
      status={<TypingIndicator />}
      top={(
        <>
          {replying && (
            <ReplyBar
              author={replying.author}
              content={replying.content}
              ping={replyPing}
              onPingChange={setReplyPing}
              onCancel={cancelReply}
            />
          )}
          <UploadChips attachments={pendingAttachments} progress={uploadProgress} onRemove={removePendingAttachment} />
        </>
      )}
      spellcheck={spellcheck}
      showSendButton={showSendButton}
      onSpellcheckChange={setSpellcheck}
      onShowSendButtonChange={setShowSendButton}
    />
  );
}
