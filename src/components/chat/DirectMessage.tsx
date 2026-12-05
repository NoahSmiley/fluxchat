import { memo, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { DMMessage } from "@/types/shared.js";
import { MessageRow } from "./MessageRow.js";
import { MessageEmbeds } from "./embeds/MessageEmbeds.js";
import type { RenderedMessage } from "./renderMessage.js";

/**
 * One message of a DM conversation, memoized like ChannelMessage: its props stay the same while
 * the message does, so hovering, presence changes and new messages re-render only the rows they
 * change. DMs are end-to-end encrypted, so the server can't unfurl them: each link is asked for.
 */
export const DirectMessage = memo(function DirectMessage({
  message: msg, body, head, authorName, authorImage, replyAuthorImage, own, active, focusTarget, toolbar,
  onHover, onContextMenu, onKeyDown,
}: {
  message: DMMessage;
  body: RenderedMessage;
  head: boolean;
  authorName: string;
  authorImage: string | null | undefined;
  replyAuthorImage: string | null | undefined;
  own: boolean;
  active: boolean;
  focusTarget: boolean;
  /** Only on the hovered row, or the one whose menu is open. */
  toolbar: ReactNode | undefined;
  onHover: (id: string | null) => void;
  onContextMenu: (e: MouseEvent<HTMLDivElement>, id: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>, id: string) => void;
}) {
  return (
    <MessageRow
      id={msg.id}
      head={head}
      authorName={authorName}
      authorImage={authorImage}
      createdAt={msg.createdAt}
      html={body.html}
      emojiOnly={body.emojiOnly}
      linkOnly={body.linkOnly}
      reply={body.reply}
      replyAuthorImage={replyAuthorImage}
      mentionsMe={body.mentionsMe && !own}
      own={own}
      active={active}
      focusTarget={focusTarget}
      extras={body.urls.length > 0 && <MessageEmbeds links={body.urls} />}
      toolbar={toolbar}
      onHover={onHover}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    />
  );
});
