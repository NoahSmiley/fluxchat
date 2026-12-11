import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { X } from "lucide-react";
import type { Attachment } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { type ThreadConversation } from "@/stores/chat/threads.js";
import { getFileUrl } from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { stickerLabel } from "@/lib/stickers.js";
import { namesById } from "@/lib/names.js";
import { Appear, IconButton } from "@/components/ui/index.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { Composer, type Mentionable } from "./Composer.js";
import { fileIcon, formatFileSize, photoSrcSet } from "./MessageAttachments.js";
import { coverWidth } from "./embeds/layout.js";
import { useChatUi } from "./chatUiStore.js";
import { openCreatePoll } from "./polls/CreatePollDialog.js";

/** typing_start goes out at most this often while you type; the server times it out on its own. */
const TYPING_RESEND_MS = 2_500;
const TYPING_IDLE_MS = 3_000;

/**
 * Who is typing in the channel (or thread), other than you, by the names the server shows (their
 * nicknames there): "noah is typing", with the dots, the one continuous motion chat allows
 * besides speaking.
 */
function TypingIndicator({ channelId }: { channelId: string | null }) {
  const selfId = useAuthStore((s) => s.user?.id);
  const names = useChatStore(useShallow((s) => {
    const typers = channelId ? s.typingUsers[channelId] : undefined;
    if (!typers) return [];
    const known = namesById(s.members);
    return [...typers]
      .filter((id) => id !== selfId)
      .map((id) => known.get(id) ?? id.slice(0, 8));
  }));
  const text = names.length === 1
    ? <><strong>{names[0]}</strong> is typing</>
    : names.length === 2
      ? <><strong>{names[0]}</strong> and <strong>{names[1]}</strong> are typing</>
      : names.length === 3
        ? <><strong>{names[0]}</strong>, <strong>{names[1]}</strong> and <strong>{names[2]}</strong> are typing</>
        : <>Several people are typing</>;
  // It rises into its line as someone starts, and sinks back when they stop (chat-editing.css).
  return (
    <Appear show={names.length > 0}>
      {names.length > 0 && (
        <span className="typing-indicator">
          <span className="typing-dots" aria-hidden="true"><span /><span /><span /></span>
          <span className="typing-text">{text}</span>
        </span>
      )}
    </Appear>
  );
}

/** A chip's picture: 36 px square (chat-editing.css), a scaled copy of the photo where there is one. */
const CHIP = { width: 36, height: 36 } as const;

function ChipThumb({ att }: { att: Attachment }) {
  const url = getFileUrl(att.id, att.filename);
  const srcSet = photoSrcSet(url, att);
  return <img className="upload-chip-thumb" src={url} srcSet={srcSet} sizes={srcSet ? `${coverWidth(att, CHIP)}px` : undefined} alt="" draggable={false} />;
}

/** Chips pop in and shrink away as files are added and taken off, the rest sliding over (glideFlow). */
const glideChips = (tray: HTMLElement | null) => (tray ? glideFlow(tray, { motion: "pop" }) : undefined);

/**
 * A chip's key: by file name (and how many before it share it), so a file's chip stays the same
 * one as it goes from uploading to uploaded rather than popping in again.
 */
function chipKey(name: string, before: Attachment[]) {
  return `${name}:${before.filter((a) => a.filename === name).length}`;
}

/**
 * Files attached to the next message, and the ones still uploading (progress 0-100 by file name).
 * The tray rises into the composer with the first and sinks out with the last (Appear).
 */
function UploadChips({ attachments, progress, onRemove }: {
  attachments: Attachment[];
  progress: Record<string, number>;
  onRemove: (id: string) => void;
}) {
  const uploading = Object.entries(progress).filter(([name]) => !attachments.some((a) => a.filename === name));
  const any = attachments.length > 0 || uploading.length > 0;
  // One list, so a chip keeps its key (and its element) from uploading to uploaded.
  const chips = [
    ...attachments.map((att, i) => {
      const Icon = fileIcon(att.contentType, att.filename);
      return (
        <div key={chipKey(att.filename, attachments.slice(0, i))} className="upload-chip" data-glide="">
          {att.contentType.startsWith("image/")
            ? <ChipThumb att={att} />
            : <span className="upload-chip-icon" aria-hidden="true"><Icon /></span>}
          <span className="upload-chip-text">
            <span className="upload-chip-name">{att.filename}</span>
            <span className="upload-chip-meta">{formatFileSize(att.size)}</span>
          </span>
          <IconButton label={`Remove ${att.filename}`} icon={<X />} size="sm" onClick={() => onRemove(att.id)} />
        </div>
      );
    }),
    ...uploading.map(([name, pct]) => {
      const Icon = fileIcon("", name);
      return (
        <div key={chipKey(name, attachments)} className="upload-chip" data-uploading="" data-glide="">
          <span className="upload-chip-icon" aria-hidden="true"><Icon /></span>
          <span className="upload-chip-text">
            <span className="upload-chip-name">{name}</span>
            <span className="upload-chip-meta tabular-nums">Uploading {Math.round(pct)}%</span>
          </span>
          <span
            className="upload-chip-progress"
            role="progressbar"
            aria-label={`Uploading ${name}`}
            aria-valuenow={Math.round(pct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${pct}%` }} />
          </span>
        </div>
      );
    }),
  ];

  return (
    <Appear show={any}>
      {any && <div className="composer-uploads ui-rise" ref={glideChips}>{chips}</div>}
    </Appear>
  );
}
/**
 * The composer for a text channel, or with `thread` for the thread open beside it: uploads,
 * mentions, typing. It follows no one's presence: the mention list reads each person's as it shows
 * them (Composer.tsx), so people coming and going never render the composer.
 */
export function MessageInput({ thread }: { thread?: ThreadConversation } = {}) {
  const channel = useChatStore(useShallow((s) => ({
    activeChannelId: s.activeChannelId,
    channelName: s.channels.find((c) => c.id === s.activeChannelId)?.name,
    members: s.members,
    pendingAttachments: s.pendingAttachments, uploadProgress: s.uploadProgress,
  })));
  const { members } = channel;
  const { activeChannelId, pendingAttachments, uploadProgress } = thread ?? channel;
  const channelName = thread ? thread.name : channel.channelName;
  // The store's actions never change, so they are read where they're used.
  const { sendMessage, uploadFile, removePendingAttachment } = thread ?? useChatStore.getState();
  const selfId = useAuthStore((s) => s.user?.id);

  const typingSentAt = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const mentionables = useMemo((): Mentionable[] => members
    .filter((m) => m.userId !== selfId)
    .map((m) => ({ userId: m.userId, username: m.username, nickname: m.nickname ?? undefined, image: m.image })), [members, selfId]);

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
      draftKey={thread?.draftKey ?? activeChannelId}
      placeholder={channelName ? `Message ${channelName}` : "Message"}
      onSend={sendMessage}
      hasAttachments={pendingAttachments.length > 0}
      onAttach={(files) => files.forEach((file) => uploadFile(file))}
      // Polls are for the channel itself: a thread's composer offers none.
      onCreatePoll={activeChannelId && !thread ? () => openCreatePoll(activeChannelId) : undefined}
      mentionables={mentionables}
      memberNames={memberNames}
      onTyping={typing}
      onStopTyping={stopTyping}
      onEditLast={() => {
        // A poll's text is its question, which can't be edited, and a sticker has no text: the last
        // message you wrote.
        const last = [...(thread?.messages ?? useChatStore.getState().messages)].reverse()
          .find((m) => m.senderId === selfId && !m.poll && stickerLabel(m.content) === null);
        if (!last) return false;
        useChatUi.getState().startEditing(last.id);
        return true;
      }}
      // A sticker goes out on its own: the waiting uploads stay for the next message. In a thread
      // `activeChannelId` is the thread's, so stickers and GIFs go there.
      expressions={{
        where: "channel",
        send: (content) => !!activeChannelId && gateway.send({ type: "send_message", channelId: activeChannelId, content }),
      }}
      status={<TypingIndicator channelId={activeChannelId} />}
      top={<UploadChips attachments={pendingAttachments} progress={uploadProgress} onRemove={removePendingAttachment} />}
    />
  );
}
