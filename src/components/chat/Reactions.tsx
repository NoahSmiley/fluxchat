import { useCallback, useLayoutEffect, useState, type MouseEvent } from "react";
import { SmilePlus } from "lucide-react";
import type { CustomEmoji } from "@/types/shared.js";
import type { ReactionGroup } from "@/stores/chat/types.js";
import { RollingCount, Tooltip } from "@/components/ui/index.js";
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
 * pops in (0.6 to 1.05 to 1), one taken away shrinks where it was, and the rest slide over. The row
 * of chips carries this, since the first chip arrives with the row, and the last leaves with it.
 * A message that mounts with its chips, or gets them as it loads, shows them as they are.
 *
 * Only rows with chips are watched: most messages have none, and a watched row pays for every
 * change in it and every size it takes. A row gets the watch when its first chip comes, the chips
 * a commit later, so even the first pops in; once watched, it stays so until it unmounts, so the
 * last chip shrinks away as well.
 *
 * Returns the row's ref (null while unwatched) and whether to show its chips yet.
 */
export function useReactionGlide(hasReactions: boolean): { ref: ((row: HTMLElement | null) => (() => void) | undefined) | undefined; showChips: boolean } {
  const [mountedAt] = useState(() => performance.now());
  // 0: unwatched; 1: watched, its chips the next commit; 2: watched, chips shown.
  const [stage, setStage] = useState(hasReactions ? 2 : 0);
  useLayoutEffect(() => {
    if (hasReactions && stage < 2) setStage(stage + 1);
  }, [hasReactions, stage]);
  // What arrives within REACTIONS_SETTLE_MS of the row mounting lands as it is, as before.
  const ref = useCallback((row: HTMLElement | null) => (
    row ? glideFlow(row, { settle: Math.max(0, mountedAt + REACTIONS_SETTLE_MS - performance.now()), motion: "pop" }) : undefined
  ), [mountedAt]);
  return { ref: stage > 0 ? ref : undefined, showChips: stage === 2 };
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
              data-glide=""
              aria-pressed={reacted}
              aria-label={`${label}, ${group.userIds.length} ${group.userIds.length === 1 ? "reaction" : "reactions"}${reacted ? ", including yours" : ""}`}
              onClick={() => onToggle(group.emoji, reacted)}
            >
              <span className="reaction-chip-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(group.emoji, customEmojis, API_BASE) }} />
              <RollingCount className="reaction-chip-count" value={group.userIds.length} />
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
