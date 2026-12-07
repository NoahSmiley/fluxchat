import type { ReactNode } from "react";
import { Forward } from "lucide-react";
import type { ForwardedMessage } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Tooltip } from "@/components/ui/index.js";
import { MessageAttachments } from "../MessageAttachments.js";
import { MessageEmbeds } from "../embeds/MessageEmbeds.js";
import type { RenderedMessage } from "../renderMessage.js";
import { formatFullDate, formatShortDateTime } from "../time.js";
import { MessageHtml } from "../formatting/MessageHtml.js";
import "./forward.css";

/**
 * A forwarded message in a list: a quiet frame, a hairline down its side, with "Forwarded", the
 * original's text, files and embeds as they were, and a line saying who wrote it, where and when,
 * which jumps to the original. A forward of a direct message is the forwarder's word for it (the
 * server can't read a DM, so nothing checked it): its line says so ("according to tim") and goes
 * nowhere.
 */
export function ForwardFrame({ forward, messageId, body, compact, serverPreviews, nameOf, forwarder, trailing }: {
  forward: ForwardedMessage;
  /** The forward's own id: spoilers revealed in it stay revealed when it is drawn again. */
  messageId?: string;
  /** The snapshot's text, rendered (forwardBody). */
  body: RenderedMessage;
  /** Search results: photos and linked images as thumbnails. */
  compact: boolean;
  serverPreviews?: boolean;
  nameOf?: (userId: string) => string;
  /** Who forwarded it, by name: whose word a told forward is. */
  forwarder?: string;
  /** The forward's own marks (pinned), after the text. */
  trailing?: ReactNode;
}) {
  const channelName = useChatStore((s) => s.channels.find((c) => c.id === forward.channelId)?.name);
  const { told } = forward;
  const author = told ? told.authorName : (nameOf?.(forward.authorId) ?? "Someone");
  const where = told ? (told.place ?? "a direct message") : channelName;
  const source = `${author}${where ? ` in ${where}` : ""} · ${formatShortDateTime(forward.createdAt)}`;
  return (
    <div className="msg-forward">
      <div className="msg-forward-label">
        <Forward aria-hidden="true" />
        <span>Forwarded</span>
        {!body.html && trailing}
      </div>
      {body.html && (
        <div className="msg-body" data-emoji-only={body.emojiOnly || undefined} data-link-only={body.linkOnly || undefined}>
          <MessageHtml html={body.html} messageId={messageId} />
          {forward.editedAt && (
            <Tooltip content={`Edited ${formatFullDate(forward.editedAt)}`}>
              <span className="msg-edited" tabIndex={-1}>(edited)</span>
            </Tooltip>
          )}
          {trailing}
        </div>
      )}
      {!!forward.attachments?.length && <MessageAttachments attachments={forward.attachments} compact={compact} />}
      {(body.urls.length > 0 || !!forward.embeds?.length) && (
        <MessageEmbeds links={body.urls} embeds={forward.embeds} serverPreviews={serverPreviews} compact={compact} />
      )}
      {told ? (
        <span className="msg-forward-source" data-told="">
          {source}{forwarder && forwarder !== author && ` · according to ${forwarder}`}
        </span>
      ) : (
        <button
          type="button"
          className="msg-forward-source"
          aria-label={`Jump to the original: ${source}`}
          onClick={() => void useChatStore.getState().jumpToMessage({
            channelId: forward.channelId, messageId: forward.messageId, createdAt: forward.createdAt,
          })}
        >
          {source}
        </button>
      )}
    </div>
  );
}
