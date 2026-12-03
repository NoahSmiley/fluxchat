import type { MouseEvent } from "react";
import { SmilePlus } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { Tooltip } from "@/components/ui/index.js";
import { getEmojiLabel, renderEmoji } from "@/lib/emoji.js";
import { API_BASE } from "@/lib/serverUrl.js";

/** "noah", "noah and tim", "noah, tim and 3 others" */
export function formatReactors(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const rest = names.length - 2;
  return `${names[0]}, ${names[1]} and ${rest} other${rest === 1 ? "" : "s"}`;
}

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
