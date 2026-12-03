import type { Message, WSServerEventOf } from "@/types/shared.js";
import { isUserMentioned } from "@/lib/mention.js";
import { playMessageSound, showDesktopNotification, shouldNotifyChannel } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useNotifStore } from "@/stores/notifications.js";
import { useChatStore } from "./store.js";
import { channelSnapshots, updateSnapshotMessages } from "./snapshots.js";

export function handleMessage({ message, attachments }: WSServerEventOf<"message">) {
  const msg: Message = attachments?.length ? { ...message, attachments } : message;
  const state = useChatStore.getState();
  const self = useAuthStore.getState().user;
  const isFromSelf = msg.senderId === self?.id;
  const channel = state.channels.find((c) => c.id === msg.channelId);

  if (msg.channelId === state.activeChannelId) {
    useChatStore.setState((s) => ({ messages: [...s.messages, msg] }));
  } else if (!isFromSelf) {
    trackUnread(msg, channel?.parentId ?? null, self?.username);
    const snapshot = channelSnapshots.get(msg.channelId);
    if (snapshot) snapshot.messages = [...snapshot.messages, msg];
  }

  if (isFromSelf || (msg.channelId === state.activeChannelId && document.hasFocus())) return;
  if (shouldNotifyChannel(msg.channelId, msg.senderId, msg.content, channel?.parentId, self?.username)) {
    playMessageSound();
    showDesktopNotification(state.members.find((m) => m.userId === msg.senderId)?.username ?? "Someone", msg.content);
  }
}

/** Unread dot unless the channel/category is muted; mention badge unless mentions are muted too. */
function trackUnread(msg: Message, parentId: string | null, selfUsername: string | undefined) {
  const notif = useNotifStore.getState();
  if (notif.isUserMuted(msg.senderId)) return;

  const muted = notif.isChannelMuted(msg.channelId) || (!!parentId && notif.isCategoryMuted(parentId));
  const mentionMuted = notif.isChannelMentionMuted(msg.channelId) || (!!parentId && notif.isCategoryMentionMuted(parentId));
  const countMention = !!selfUsername && isUserMentioned(msg.content, selfUsername) && !mentionMuted;
  if (muted && !countMention) return;

  useChatStore.setState((s) => ({
    ...(!muted && { unreadChannels: new Set(s.unreadChannels).add(msg.channelId) }),
    ...(countMention && {
      mentionCounts: { ...s.mentionCounts, [msg.channelId]: (s.mentionCounts[msg.channelId] ?? 0) + 1 },
    }),
  }));
}

export function handleTyping({ channelId, userId, active }: WSServerEventOf<"typing">) {
  useChatStore.setState((s) => {
    const typers = s.typingUsers[channelId];
    if ((typers?.has(userId) ?? false) === active) return s;
    const next = new Set(typers);
    if (active) next.add(userId);
    else next.delete(userId);
    return { typingUsers: { ...s.typingUsers, [channelId]: next } };
  });
}

/** Applies `change` to the message wherever it is shown: the channel, search results, snapshots. */
function updateMessage(messageId: string, change: (m: Message) => Message) {
  const update = (messages: Message[]) => messages.map((m) => (m.id === messageId ? change(m) : m));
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

/** The old embeds were for the old text; the server sends new ones (until then, links are asked for). */
export function handleMessageEdit({ messageId, content, editedAt }: WSServerEventOf<"message_edit">) {
  updateMessage(messageId, (m) => ({ ...m, content, editedAt, embeds: undefined }));
}

export function handleMessageEmbeds({ messageId, embeds, suppressEmbeds }: WSServerEventOf<"message_embeds">) {
  updateMessage(messageId, (m) => ({ ...m, embeds, suppressEmbeds: suppressEmbeds || m.suppressEmbeds || undefined }));
}

export function handleMessageDelete({ messageId }: WSServerEventOf<"message_delete">) {
  const remove = (messages: Message[]) => messages.filter((m) => m.id !== messageId);
  useChatStore.setState((s) => {
    const inMessages = s.messages.some((m) => m.id === messageId);
    const inSearch = s.searchResults?.some((m) => m.id === messageId) ?? false;
    if (!inMessages && !inSearch) return s;
    return {
      ...(inMessages && { messages: remove(s.messages) }),
      ...(inSearch && s.searchResults && { searchResults: remove(s.searchResults) }),
    };
  });
  updateSnapshotMessages(remove);
}

export function handleReactionAdd({ messageId, userId, emoji }: WSServerEventOf<"reaction_add">) {
  useChatStore.setState((s) => {
    const groups = s.reactions[messageId] ?? [];
    const group = groups.find((g) => g.emoji === emoji);
    if (group?.userIds.includes(userId)) return s;
    const next = group
      ? groups.map((g) => (g === group ? { ...g, userIds: [...g.userIds, userId] } : g))
      : [...groups, { emoji, userIds: [userId] }];
    return { reactions: { ...s.reactions, [messageId]: next } };
  });
}

export function handleReactionRemove({ messageId, userId, emoji }: WSServerEventOf<"reaction_remove">) {
  useChatStore.setState((s) => {
    const groups = s.reactions[messageId];
    if (!groups) return s;
    const next = groups
      .map((g) => (g.emoji === emoji ? { ...g, userIds: g.userIds.filter((id) => id !== userId) } : g))
      .filter((g) => g.userIds.length > 0);
    return { reactions: { ...s.reactions, [messageId]: next } };
  });
}
