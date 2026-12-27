import type { ActivityInfo, Channel, MemberWithUser, Message, WSServerEventOf } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { markGone } from "@/lib/leaving.js";
import { isUserMentioned } from "@/lib/mention.js";
import { namesById } from "@/lib/names.js";
import { playMessageSound, showDesktopNotification, shouldNotifyChannel } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { useDMStore } from "@/stores/dm/store.js";
import { useNotifStore } from "@/stores/notifications.js";
// Join/leave cues and soundboard playback belong to the voice store.
import { handleSoundboardPlay, handleVoiceJoinLeave } from "@/stores/voice/gateway-sounds.js";
import { channelSnapshots, serverSnapshots, updateSnapshotMessages, useChatStore } from "./store.js";
import { handleMessagePin } from "./pins.js";
import { handlePollResults, handlePollUpdate, notificationText } from "./polls.js";
import { handleStickersChanged } from "./stickers.js";
import { withReaction } from "./reactions.js";
import {
  handleThreadCreated, handleThreadDeleted, handleThreadMessage, handleThreadUpdate, reactInThread, updateThreadMessages,
} from "./threads.js";
import { handleMemberLeft } from "./moderation.js";
// Read state kept by the server: badges on connect, acks while reading (readState.ts).
import { resetReadState } from "./readState.js";

const { getState: get, setState: set } = useChatStore;

let voiceModule: Promise<typeof import("@/stores/voice/store.js")> | undefined;

/** Loaded on demand so the chat store doesn't pull in the voice stack (LiveKit, audio pipeline) at import time. */
async function voiceStore() {
  voiceModule ??= import("@/stores/voice/store.js");
  return (await voiceModule).useVoiceStore.getState();
}

const ACTIVITY_POLL_MS = 15_000;
const TOAST_TTL_MS = 15_000;

// ── Messages ──

function handleMessage({ message, attachments }: WSServerEventOf<"message">) {
  const msg: Message = attachments?.length ? { ...message, attachments } : message;
  const state = get();
  const self = useAuthStore.getState().user;
  const isFromSelf = msg.senderId === self?.id;
  const channel = state.channels.find((c) => c.id === msg.channelId);

  if (msg.channelId === state.activeChannelId) {
    set((s) => ({ messages: [...s.messages, msg] }));
  } else if (!isFromSelf) {
    trackUnread(msg, channel?.parentId ?? null, self?.username);
    const snapshot = channelSnapshots.get(msg.channelId);
    if (snapshot) snapshot.messages = [...snapshot.messages, msg];
  }

  if (isFromSelf || (msg.channelId === state.activeChannelId && document.hasFocus())) return;
  if (shouldNotifyChannel(msg.channelId, msg.content, channel?.parentId, self?.username)) {
    playMessageSound();
    showDesktopNotification(namesById(state.members).get(msg.senderId) ?? "Someone", notificationText(msg));
  }
}

/** Unread dot unless the channel/category is muted; mention badge unless mentions are muted too. */
function trackUnread(msg: Message, parentId: string | null, selfUsername: string | undefined) {
  const notif = useNotifStore.getState();
  const muted = notif.isChannelMuted(msg.channelId) || (!!parentId && notif.isCategoryMuted(parentId));
  const mentionMuted = notif.isChannelMentionMuted(msg.channelId) || (!!parentId && notif.isCategoryMentionMuted(parentId));
  const countMention = !!selfUsername && isUserMentioned(msg.content, selfUsername) && !mentionMuted;
  if (muted && !countMention) return;
  set((s) => ({
    ...(!muted && { unreadChannels: new Set(s.unreadChannels).add(msg.channelId) }),
    ...(countMention && { mentionCounts: { ...s.mentionCounts, [msg.channelId]: (s.mentionCounts[msg.channelId] ?? 0) + 1 } }),
  }));
}

/** Applies `update` to every list that shows the message: the channel, search results, snapshots, the open thread. */
function updateLists(messageId: string, update: (messages: Message[]) => Message[]) {
  set((s) => {
    const inMessages = s.messages.some((m) => m.id === messageId);
    const inSearch = s.searchResults?.some((m) => m.id === messageId) ?? false;
    if (!inMessages && !inSearch) return s;
    return {
      ...(inMessages && { messages: update(s.messages) }),
      ...(inSearch && s.searchResults && { searchResults: update(s.searchResults) }),
    };
  });
  updateSnapshotMessages(update);
  updateThreadMessages(messageId, update);
}

function updateMessage(messageId: string, change: (m: Message) => Message) {
  updateLists(messageId, (messages) => messages.map((m) => (m.id === messageId ? change(m) : m)));
}

/** Adds or takes away `userId`'s `emoji` on a message, in the channel's list and the open thread's. */
function react(messageId: string, emoji: string, userId: string, add: boolean) {
  set((s) => {
    const reactions = withReaction(s.reactions, messageId, emoji, userId, add);
    return reactions === s.reactions ? s : { reactions };
  });
  reactInThread(messageId, emoji, userId, add);
}

function handleTyping({ channelId, userId, active }: WSServerEventOf<"typing">) {
  set((s) => {
    const typers = s.typingUsers[channelId];
    if ((typers?.has(userId) ?? false) === active) return s;
    const next = new Set(typers);
    if (active) next.add(userId);
    else next.delete(userId);
    return { typingUsers: { ...s.typingUsers, [channelId]: next } };
  });
}

// ── People ──

function handlePresence({ userId, status }: WSServerEventOf<"presence">) {
  // The server masks invisible users as "offline" to everyone, including the user
  // themselves; ignore that echo so our own invisible status survives.
  if (status === "offline" && userId === useAuthStore.getState().user?.id) return;

  set((s) => {
    const wasOnline = s.onlineUsers.has(userId);
    if (status === "offline" ? !wasOnline : wasOnline && s.userStatuses[userId] === status) return s;

    const onlineUsers = new Set(s.onlineUsers);
    const userStatuses = { ...s.userStatuses };
    if (status === "offline") {
      onlineUsers.delete(userId);
      delete userStatuses[userId];
    } else {
      onlineUsers.add(userId);
      userStatuses[userId] = status;
    }
    return { onlineUsers, userStatuses };
  });
}

function handleActivityUpdate({ userId, activity }: WSServerEventOf<"activity_update">) {
  set((s) => {
    const userActivities = { ...s.userActivities };
    if (activity) userActivities[userId] = activity;
    else delete userActivities[userId];
    return { userActivities };
  });
}

function handleMemberJoined({ type: _type, ...member }: WSServerEventOf<"member_joined">) {
  const { activeServerId, members } = get();
  if (member.serverId !== activeServerId || members.some((m) => m.userId === member.userId)) return;
  // Someone new has no header yet.
  set((s) => ({ members: [...s.members, { ...member, joinedAt: new Date().toISOString(), bannerCss: null }] }));
}

/** A nickname changed: the open server's members take it, and a server kept for later (store.ts) too. */
function handleMemberNicknameUpdated({ serverId, userId, nickname }: WSServerEventOf<"member_nickname_updated">) {
  const rename = (members: MemberWithUser[]) => (members.some((m) => m.userId === userId && m.serverId === serverId)
    ? members.map((m) => (m.userId === userId && m.serverId === serverId ? { ...m, nickname } : m))
    : members);
  set((s) => {
    const members = rename(s.members);
    return members === s.members ? s : { members };
  });
  const kept = serverSnapshots.get(serverId);
  if (kept) kept.members = rename(kept.members);
}

function handleMemberRoleUpdated({ serverId, userId, role }: WSServerEventOf<"member_role_updated">) {
  const isSelf = userId === useAuthStore.getState().user?.id;
  set((s) => ({
    members: s.members.map((m) => (m.userId === userId && m.serverId === serverId ? { ...m, role } : m)),
    servers: isSelf ? s.servers.map((sv) => (sv.id === serverId ? { ...sv, role } : sv)) : s.servers,
  }));
}

/**
 * Someone's profile changed: everywhere that shows them takes it at once (calls follow in
 * src/stores/voice/events.ts). Absent JSON keys mean "unchanged", so spreading only overwrites
 * what the server sent.
 */
function handleProfileUpdate({ type: _type, userId, ...changes }: WSServerEventOf<"profile_update">) {
  set((s) => ({ members: s.members.map((m) => (m.userId === userId ? { ...m, ...changes } : m)) }));
  // Yourself: your own profile, also when it changed on another device or by signing in again.
  const self = useAuthStore.getState().user;
  if (self?.id === userId) useAuthStore.setState({ user: { ...self, ...changes } });
  // Direct messages name the other person from the conversation list.
  useDMStore.setState((s) => ({
    dmChannels: s.dmChannels.map((dm) => (dm.otherUser.id === userId ? { ...dm, otherUser: { ...dm.otherUser, ...changes } } : dm)),
  }));
}

// ── Channels and rooms ──

function patchChannel(channelId: string, patch: Partial<Channel>) {
  set((s) => ({ channels: s.channels.map((c) => (c.id === channelId ? { ...c, ...patch } : c)) }));
}

function handleChannelUpdate({ channelId, name, bitrate, voiceServer, musicServer }: WSServerEventOf<"channel_update">) {
  patchChannel(channelId, {
    ...(name != null && { name }), bitrate, ...(voiceServer !== undefined && { voiceServer }), ...(musicServer !== undefined && { musicServer }),
  });
  if (bitrate == null) return;
  voiceStore().then((voice) => {
    if (voice.connectedChannelId === channelId) voice.applyBitrate(bitrate);
  });
}

function handleRoomDeleted({ channelId, serverId }: WSServerEventOf<"room_deleted">) {
  const { activeServerId, activeChannelId, channels, selectChannel } = get();
  if (serverId !== activeServerId) return;

  const wasActive = activeChannelId === channelId;
  set({
    channels: channels.filter((c) => c.id !== channelId),
    ...(wasActive && { activeChannelId: null, messages: [], reactions: {} }),
  });
  if (wasActive) {
    const fallback = channels.find((c) => c.type === "text");
    if (fallback) selectChannel(fallback.id);
  }

  voiceStore().then((voice) => {
    if (voice.connectedChannelId === channelId) voice.leaveVoiceChannel();
  });
}

function handleRoomKnock({ channelId, userId, username }: WSServerEventOf<"room_knock">) {
  const timestamp = Date.now();
  set((s) => ({ roomKnocks: [...s.roomKnocks, { channelId, userId, username, timestamp }] }));
  setTimeout(() => get().dismissKnock(timestamp), TOAST_TTL_MS);
}

function handleRoomInvite({ channelId, channelName, inviterId, inviterUsername, serverId }: WSServerEventOf<"room_invite">) {
  const timestamp = Date.now();
  set((s) => ({ roomInvites: [...s.roomInvites, { channelId, channelName, inviterId, inviterUsername, serverId, timestamp }] }));
  setTimeout(() => get().dismissRoomInvite(timestamp), TOAST_TTL_MS);
}

// ── The connection ──

let activityPoll: ReturnType<typeof setInterval> | null = null;
let lastActivityName: string | null = null;

/** Reports the game/app detected by the desktop shell as our activity, while in voice. */
async function pollActivity() {
  try {
    if (!(await voiceStore()).connectedChannelId) return;
    const { invoke } = await import("@tauri-apps/api/core");
    const detected = await invoke<Pick<ActivityInfo, "name" | "activityType"> | null>("detect_activity");
    const name = detected?.name ?? null;
    if (name === lastActivityName) return;
    lastActivityName = name;
    gateway.send({ type: "update_activity", activity: detected && { name: detected.name, activityType: detected.activityType } });
  } catch {
    // The shell couldn't inspect running processes.
  }
}

function stopActivityPolling() {
  if (activityPoll) clearInterval(activityPoll);
  activityPoll = null;
  lastActivityName = null;
}

gateway.onConnect(() => {
  // Presence is re-sent by the server after (re)connect; start from just ourselves.
  const user = useAuthStore.getState().user;
  set({
    onlineUsers: new Set(user ? [user.id] : []),
    userStatuses: user ? { [user.id]: user.status ?? "online" } : {},
    userActivities: {},
  });

  const { channels, activeChannelId } = get();
  const textChannels = channels.filter((c) => c.type === "text");
  if (textChannels.length > 0) {
    for (const channel of textChannels) gateway.send({ type: "join_channel", channelId: channel.id });
  } else if (activeChannelId) {
    gateway.send({ type: "join_channel", channelId: activeChannelId });
  }

  useCryptoStore.getState().initialize().catch((e) => dbg("chat", "Crypto init failed:", e));

  stopActivityPolling();
  pollActivity();
  activityPoll = setInterval(pollActivity, ACTIVITY_POLL_MS);
});

gateway.on((event) => {
  switch (event.type) {
    // A thread's messages go to its own list and marks (threads.ts).
    case "message": return void (handleThreadMessage(event) || handleMessage(event));
    case "typing": return handleTyping(event);
    // The old embeds were for the old text; the server sends new ones (until then, links are asked for).
    case "message_edit": return updateMessage(event.messageId, (m) => ({ ...m, content: event.content, editedAt: event.editedAt, embeds: undefined }));
    case "message_embeds":
      return updateMessage(event.messageId, (m) => ({ ...m, embeds: event.embeds, suppressEmbeds: event.suppressEmbeds || m.suppressEmbeds || undefined }));
    // Marked first, so its row slides out as it goes (src/lib/leaving.ts).
    case "message_delete":
      markGone(event.messageId);
      return updateLists(event.messageId, (messages) => messages.filter((m) => m.id !== event.messageId));
    case "reaction_add": return react(event.messageId, event.emoji, event.userId, true);
    case "reaction_remove": return react(event.messageId, event.emoji, event.userId, false);

    case "presence": return handlePresence(event);
    case "activity_update": return handleActivityUpdate(event);
    case "member_joined": return handleMemberJoined(event);
    case "member_left": return handleMemberLeft(event);
    case "member_role_updated": return handleMemberRoleUpdated(event);
    case "member_nickname_updated": return handleMemberNicknameUpdated(event);
    case "profile_update": return handleProfileUpdate(event);
    case "server_updated": return set((s) => ({
      servers: s.servers.map((sv) => (sv.id === event.serverId
        ? {
          ...sv, name: event.name,
          ...(event.threadCleanup !== undefined && { threadCleanup: event.threadCleanup }),
          ...(event.voiceServer !== undefined && { voiceServer: event.voiceServer }),
          ...(event.musicServer !== undefined && { musicServer: event.musicServer }),
          ...(event.fileServer !== undefined && { fileServer: event.fileServer }),
        }
        : sv)),
    }));

    case "channel_update": return handleChannelUpdate(event);
    case "room_created":
      if (event.channel.serverId !== get().activeServerId) return;
      return set((s) => (s.channels.some((c) => c.id === event.channel.id) ? s : { channels: [...s.channels, event.channel] }));
    case "room_deleted": return handleRoomDeleted(event);
    case "room_lock_toggled": return patchChannel(event.channelId, { isLocked: event.isLocked });
    // The room's runner left; it now belongs to whoever has been in it longest.
    case "room_creator_changed": return patchChannel(event.channelId, { creatorId: event.creatorId });

    case "room_knock": return handleRoomKnock(event);
    case "room_knock_accepted": return void voiceStore().then((voice) => voice.joinVoiceChannel(event.channelId));
    case "room_invite": return handleRoomInvite(event);
    case "room_force_move": return void voiceStore().then((voice) => voice.joinVoiceChannel(event.targetChannelId));
    case "soundboard_play": return handleSoundboardPlay(event);
    case "voice_join_leave": return handleVoiceJoinLeave(event);
    // Pins
    case "message_pin": return handleMessagePin(event);

    // Polls.
    case "poll_update": return handlePollUpdate(event);
    case "poll_results": return handlePollResults(event);

    // Threads (threads.ts).
    case "thread_created": return handleThreadCreated(event);
    case "thread_update": return handleThreadUpdate(event);
    case "thread_deleted": return handleThreadDeleted(event);

    case "error": return dbg("chat", `Server error: ${event.message}`);
    case "stickers_changed": return handleStickersChanged(event);
  }
});

/** Stops background work started on connect; call before `gateway.disconnect()`. */
export function teardownChatEvents() {
  stopActivityPolling();
  resetReadState();
}
