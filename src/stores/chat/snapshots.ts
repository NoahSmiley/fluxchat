import type { Channel, MemberWithUser, Message } from "@/types/shared.js";
import type { ChatState, ReactionsByMessage } from "./types.js";

// Views are restored from these snapshots on navigation, so switching channels or
// returning from DMs renders immediately while fresh data loads in the background.

interface ChannelSnapshot {
  messages: Message[];
  reactions: ReactionsByMessage;
  hasMore: boolean;
  cursor: string | null;
}

interface ServerSnapshot {
  channels: Channel[];
  members: MemberWithUser[];
  activeChannelId: string | null;
}

export const channelSnapshots = new Map<string, ChannelSnapshot>();
export const serverSnapshots = new Map<string, ServerSnapshot>();

export function snapshotChannel(channelId: string, state: ChatState) {
  channelSnapshots.set(channelId, {
    messages: state.messages,
    reactions: state.reactions,
    hasMore: state.hasMoreMessages,
    cursor: state.messageCursor,
  });
}

export function snapshotServer(serverId: string, state: ChatState) {
  serverSnapshots.set(serverId, {
    channels: state.channels,
    members: state.members,
    activeChannelId: state.activeChannelId,
  });
}

/** Applies `update` to every snapshotted channel's message list. */
export function updateSnapshotMessages(update: (messages: Message[]) => Message[]) {
  for (const snapshot of channelSnapshots.values()) {
    snapshot.messages = update(snapshot.messages);
  }
}
