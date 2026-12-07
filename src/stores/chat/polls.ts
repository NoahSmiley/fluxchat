/**
 * Polls in channels (the server's `polls`): posting one, voting, ending one early, and what the
 * gateway says of them. A poll lives on its message (`message.poll`), so the open channel, search
 * results and the other channels' snapshots show it alike. The server decides what each person
 * sees: each answer's votes come only after you voted, or once the poll has ended.
 */
import type { Message, NewPoll, Poll, WSServerEventOf } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { plainTextOf } from "@/lib/markdown.js";
import { updateSnapshotMessages, useChatStore } from "./store.js";

/** Applies `change` to the message's poll wherever it shows: the channel, search results, snapshots. */
function updatePoll(messageId: string, change: (poll: Poll) => Poll) {
  const update = (messages: Message[]) => messages.map((m) => (m.id === messageId && m.poll ? { ...m, poll: change(m.poll) } : m));
  useChatStore.setState((s) => {
    const inMessages = s.messages.some((m) => m.id === messageId);
    const inSearch = s.searchResults?.some((m) => m.id === messageId) ?? false;
    if (!inMessages && !inSearch) return s;
    return {
      ...(inMessages && { messages: update(s.messages) }),
      ...(inSearch && s.searchResults && { searchResults: update(s.searchResults) }),
    };
  });
  updateSnapshotMessages(update);
}

/**
 * How many people have voted. `voted: false` comes to your own connections after you took your
 * vote back: its results go with it, until the end.
 */
export function handlePollUpdate({ messageId, voterCount, voted }: WSServerEventOf<"poll_update">) {
  updatePoll(messageId, ({ results, ...poll }) => ({
    ...poll,
    voterCount,
    ...(results && (voted !== false || poll.ended) && { results }),
  }));
}

/** Each answer's votes: you voted, or the poll has ended. */
export function handlePollResults({ messageId, voterCount, results, ended }: WSServerEventOf<"poll_results">) {
  updatePoll(messageId, (poll) => ({ ...poll, voterCount, results, ended: ended || poll.ended }));
}

/** Posts a poll in a channel; its question is the message's text. False while the gateway is down. */
export function postPoll(channelId: string, poll: NewPoll): boolean {
  return gateway.send({ type: "send_message", channelId, content: poll.question, poll });
}

/** Votes (replacing your earlier vote), or with no answers takes your vote back. */
export function votePoll(messageId: string, answers: number[]): boolean {
  return gateway.send({ type: "poll_vote", messageId, answers });
}

/** Ends a poll before its time (its author, or an admin). */
export function endPoll(messageId: string): boolean {
  return gateway.send({ type: "poll_end", messageId });
}

/** Asks the server for a poll as you may see it now (its time is up and its results haven't come). */
export async function refreshPoll(messageId: string): Promise<Poll | null> {
  try {
    const poll = await api.getPoll(messageId);
    updatePoll(messageId, () => poll);
    return poll;
  } catch (e) {
    dbg("chat", `Couldn't load poll ${messageId}`, e);
    return null;
  }
}

/** A message as a notification says it: a poll as "Poll: <question>". */
export const notificationText = (message: Message) => {
  // Formatting marks dropped, and each spoiler only named (lib/markdown.ts).
  const text = plainTextOf(message.content);
  return message.poll ? `Poll: ${text}` : text;
};
