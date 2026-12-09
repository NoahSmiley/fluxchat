import { useEffect, useMemo, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { CornerDownRight, Forward, Pin, PinOff } from "lucide-react";
import type { Message } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { displayName, nicknamesByUsername } from "@/lib/names.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { mayPin, setPinned, showPins, usePinsStore } from "@/stores/chat/pins.js";
import { Avatar, Button, IconButton, Popover, Spinner, Tooltip } from "@/components/ui/index.js";
import { profileTrigger } from "@/components/profile/cardStore.js";
import { MessageAttachments } from "../MessageAttachments.js";
import { renderMessageCached, type RenderContext } from "../renderMessage.js";
import { forwardBody } from "../forward/forwardBody.js";
import "../forward/forward.css";
import { formatFullDate, formatShortDateTime } from "../time.js";
import { MessageHtml } from "../formatting/MessageHtml.js";
import "./pins.css";

/** The channel header's pins: a button opening the channel's pinned messages, the latest pin first. */
export function PinsButton({ channelId, channelName }: { channelId: string; channelName: string }) {
  const open = usePinsStore((s) => s.open);
  // The list is for one channel: opening another closes it.
  useEffect(() => () => showPins(null), [channelId]);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => showPins(next ? channelId : null)}
      side="bottom"
      align="end"
      flush
      className="pins-popover"
      aria-label="Pinned messages"
      trigger={<IconButton label="Pinned messages" icon={<Pin />} />}
    >
      <PinsList channelId={channelId} channelName={channelName} />
    </Popover>
  );
}

function PinsList({ channelId, channelName }: { channelId: string; channelName: string }) {
  const { pins, failed } = usePinsStore(useShallow((s) => ({ pins: s.channelId === channelId ? s.pins : null, failed: s.failed })));
  const { members, customEmojis, canUnpin } = useChatStore(useShallow((s) => ({ members: s.members, customEmojis: s.customEmojis, canUnpin: mayPin(s) })));
  const self = useAuthStore((s) => s.user);
  const memberNames = useMemo(() => new Set(members.map((m) => m.username)), [members]);
  const nicknames = nicknamesByUsername(members);
  const ctx = useMemo<RenderContext>(
    () => ({ customEmojis, apiBase: API_BASE, memberNames, selfUsername: self?.username, nicknames }),
    [customEmojis, memberNames, self?.username, nicknames],
  );
  const authorOf = (userId: string) => {
    const member = members.find((m) => m.userId === userId);
    return { id: userId, name: member ? displayName(member) : userId === self?.id ? self.username : userId.slice(0, 8), image: member?.image ?? null };
  };

  if (pins === null) {
    return failed ? (
      <div className="pins-state" role="status">
        <span>Couldn't load the pins.</span>
        <Button size="sm" variant="secondary" onClick={() => showPins(channelId)}>Retry</Button>
      </div>
    ) : (
      <div className="pins-state"><Spinner size={16} label="Loading pins" /></div>
    );
  }
  if (pins.length === 0) return <p className="pins-state">No pinned messages in {channelName}.</p>;
  return (
    <ul className="pins-list">
      {pins.map((message) => (
        <PinnedMessage key={message.id} message={message} author={authorOf(message.senderId)} ctx={ctx} canUnpin={canUnpin} />
      ))}
    </ul>
  );
}

function jumpTo(message: Message) {
  showPins(null);
  void useChatStore.getState().jumpToMessage({ channelId: message.channelId, messageId: message.id, createdAt: message.createdAt });
}

/** One pin, compact: who wrote it and when, its text and its files. A click jumps to it. */
function PinnedMessage({ message, author, ctx, canUnpin }: {
  message: Message;
  author: { id: string; name: string; image: string | null };
  ctx: RenderContext;
  canUnpin: boolean;
}) {
  // A pinned forward shows what it forwards, as the list does.
  const body = message.forward ? forwardBody(message.forward, ctx) : renderMessageCached(message, message.content, ctx);
  const attachments = message.forward ? message.forward.attachments : message.attachments;
  // Its own controls (the photos, links, the buttons) do what they do; anywhere else jumps.
  const onClick = (e: MouseEvent<HTMLLIElement>) => {
    if (!(e.target as HTMLElement).closest("a, button, video, audio")) jumpTo(message);
  };
  return (
    <li className="pin" onClick={onClick}>
      {/* Their card, in the pins' own layer; anywhere else on the pin jumps to it. */}
      <button type="button" className="pin-avatar profile-trigger" tabIndex={-1} aria-label={`${author.name}'s profile`} {...profileTrigger(author.id, "server", { side: "left", align: "start" })}>
        <Avatar name={author.name} src={author.image} size={32} decorative />
      </button>
      <div className="pin-main">
        <div className="pin-header">
          <span className="pin-author">{author.name}</span>
          <Tooltip content={formatFullDate(message.createdAt)} delay={700}>
            <time className="pin-time" dateTime={message.createdAt}>{formatShortDateTime(message.createdAt)}</time>
          </Tooltip>
        </div>
        {message.forward && (
          <div className="msg-forward-label">
            <Forward aria-hidden="true" />
            <span>Forwarded</span>
          </div>
        )}
        {body.html && (
          <div className="msg-body pin-body" data-emoji-only={body.emojiOnly || undefined}>
            <MessageHtml html={body.html} />
          </div>
        )}
        {!!attachments?.length && <MessageAttachments attachments={attachments} compact />}
      </div>
      <div className="pin-actions">
        <IconButton label="Jump to message" icon={<CornerDownRight />} size="sm" onClick={() => jumpTo(message)} />
        {canUnpin && <IconButton label="Unpin" icon={<PinOff />} size="sm" onClick={() => setPinned(message.id, false)} />}
      </div>
    </li>
  );
}
