import type { MouseEvent } from "react";
import { SmilePlus } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { Tooltip } from "@/components/ui/index.js";
import { getEmojiLabel, renderEmoji } from "@/lib/emoji.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { API_BASE } from "@/lib/serverUrl.js";

/** "noah", "noah and tim", "noah, tim and 3 others" */
export function formatReactors(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const rest = names.length - 2;
  return `${names[0]}, ${names[1]} and ${rest} other${rest === 1 ? "" : "s"}`;
}

/**
 * A page brings its reactions, but from a server that doesn't send them they arrive a moment after
 * the messages show (the store asks for them then): what arrives this soon is part of the message,
 * not a change.
 */
const REACTIONS_SETTLE_MS = 1500;

/**
 * A message's chips come and go the way the sidebar's rooms do (src/lib/glideFlow.ts): a new one
 * fades in rising, one taken away fades where it was, and the rest slide over. The message row
 * carries this (MessageRow.tsx), since the first chip arrives with the row of chips, and the last
 * leaves with it. A message that mounts with its chips, or gets them as it loads, shows them as
 * they are.
 */
export const glideReactions = (message: HTMLElement | null) => (message ? glideFlow(message, { settle: REACTIONS_SETTLE_MS }) : undefined);

/** Reaction chips under a message: tabular counts, an accent border on the ones you added. */
export function Reactions({ reactions, customEmojis, selfId, nameOf, onToggle, onAdd }: {
  reactions: ReactionGroup[];
  customEmojis: CustomEmoji[];
  selfId: string | undefined;
  nameOf: (userId: string) => string;
  onToggle: (emoji: string, reacted: boolean) => void;
  onAdd?: (anchor: HTMLElement) => void;
}) {
  return (
    <div className="msg-reactions">
      {reactions.map((group) => {
        const reacted = !!selfId && group.userIds.includes(selfId);
        const label = getEmojiLabel(group.emoji);
        const names = group.userIds.map((id) => (id === selfId ? "you" : nameOf(id)));
        return (
          <Tooltip
            key={group.emoji}
            describe={false}
            content={(
              <span className="msg-reaction-tip">
                <span className="msg-reaction-tip-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(group.emoji, customEmojis, API_BASE) }} />
                <span><strong>{label}</strong> reacted by {formatReactors(names)}</span>
              </span>
            )}
          >
            <button
              type="button"
              className="reaction-chip"
              data-glide=""
              aria-pressed={reacted}
              aria-label={`${label}, ${group.userIds.length} ${group.userIds.length === 1 ? "reaction" : "reactions"}${reacted ? ", including yours" : ""}`}
              onClick={() => onToggle(group.emoji, reacted)}
            >
              <span className="reaction-chip-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(group.emoji, customEmojis, API_BASE) }} />
              <span className="reaction-chip-count">{group.userIds.length}</span>
            </button>
          </Tooltip>
        );
      })}
      {onAdd && (
        <Tooltip content="Add reaction" describe={false}>
          <button
            type="button"
            className="reaction-chip reaction-chip-add"
            data-glide="slide"
            aria-label="Add reaction"
            onClick={(e: MouseEvent<HTMLButtonElement>) => onAdd(e.currentTarget)}
          >
            <SmilePlus />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
