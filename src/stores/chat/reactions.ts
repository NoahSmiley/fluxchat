import type { ReactionsByMessage } from "./types.js";

/**
 * `reactions` with `userId`'s `emoji` on a message added or taken away (a reaction nobody is left
 * in goes), or `reactions` itself when that changes nothing. The open channel's list and the open
 * thread's (threads.ts) keep theirs this way.
 */
export function withReaction(reactions: ReactionsByMessage, messageId: string, emoji: string, userId: string, add: boolean): ReactionsByMessage {
  const groups = reactions[messageId] ?? [];
  const group = groups.find((g) => g.emoji === emoji);
  if (!!group?.userIds.includes(userId) === add) return reactions;
  const userIds = add ? [...(group?.userIds ?? []), userId] : group!.userIds.filter((id) => id !== userId);
  const next = group ? groups.map((g) => (g === group ? { ...g, userIds } : g)) : [...groups, { emoji, userIds }];
  return { ...reactions, [messageId]: next.filter((g) => g.userIds.length > 0) };
}
