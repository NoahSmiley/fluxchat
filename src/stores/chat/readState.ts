import type { Message, ReadState, WSServerEventOf } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { useAuthStore } from "@/stores/auth.js";
import { useNotifStore } from "@/stores/notifications.js";
import { channelSnapshots, useChatStore } from "./store.js";
import { openThreadId, useThreadStore } from "./threads.js";

/**
 * Read state as the server keeps it (docs/ARCHITECTURE.md, "Read state"), so reading on one device
 * clears unread on the others. On each connect the badges of the channels in the sidebar and of the
 * threads are set from the server's read states; reading the open channel, or the open thread,
 * acks its newest message; a `read_state` from another device clears the badges it covers. Live
 * messages count as before (events.ts, threads.ts).
 */

/** How long the open channel waits before acking its newest message, so a burst is acked once. */
const ACK_DELAY_MS = 1_000;
/** How long a refresh waits, so several `read_state`s at once ask the server once. */
const REFRESH_DELAY_MS = 500;

interface Seen {
  id: string;
  createdAt: string;
}

/** The server's read states from the last fetch, until each channel's badges were set from them. Null when the server keeps none. */
let fetched: Map<string, ReadState> | null = null;
const seeded = new Set<string>();
/** Where each channel is read to (a message's `createdAt`), as far as this device knows. */
const readTo = new Map<string, string>();
/** The newest message seen in each channel, and the newest from someone else. */
const newest = new Map<string, Seen>();
const newestFromOthers = new Map<string, string>();
let ackTimer: ReturnType<typeof setTimeout> | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

function noteRead(channelId: string, at: string) {
  const known = readTo.get(channelId);
  if (known === undefined || at > known) readTo.set(channelId, at);
}

function noteNewest(channelId: string, { id, createdAt }: Seen) {
  const known = newest.get(channelId);
  if (!known || createdAt > known.createdAt) newest.set(channelId, { id, createdAt });
}

/**
 * Sets the badges of the sidebar's text channels and the server's threads from the fetched read
 * states, once per fetch, as live messages set them: unread unless the channel (a thread: its
 * channel) or its category is muted, mentions unless mentions are muted there. A thread is unread
 * only for its followers, as the server counts it. The open channel and the open thread are being
 * read, and are left to their acks.
 */
function seed() {
  if (!fetched) return;
  const { channels, activeChannelId, unreadChannels, mentionCounts } = useChatStore.getState();
  const threadView = useThreadStore.getState();
  const openThread = openThreadId(threadView);
  const categoryOf = (channelId: string) => channels.find((c) => c.id === channelId)?.parentId ?? null;
  // Each badge's id, with the channel and category whose mutes it follows.
  const badges = [
    ...channels
      .filter((c) => c.type === "text" && c.id !== activeChannelId)
      .map((c) => ({ id: c.id, channel: c.id, category: c.parentId })),
    ...Object.values(threadView.threads)
      .filter((t) => t.id !== openThread)
      .map((t) => ({ id: t.id, channel: t.parentChannelId, category: categoryOf(t.parentChannelId) })),
  ];
  const notif = useNotifStore.getState();
  const unread = new Set(unreadChannels);
  const mentions = { ...mentionCounts };
  let changed = false;
  for (const { id, channel, category } of badges) {
    const state = fetched.get(id);
    if (!state || seeded.has(id)) continue;
    seeded.add(id);
    const muted = notif.isChannelMuted(channel) || (!!category && notif.isCategoryMuted(category));
    const mentionsMuted = notif.isChannelMentionMuted(channel) || (!!category && notif.isCategoryMentionMuted(category));
    if (state.unread && !muted) unread.add(id);
    else unread.delete(id);
    if (state.mentions > 0 && !mentionsMuted) mentions[id] = state.mentions;
    else delete mentions[id];
    changed = true;
  }
  if (changed) useChatStore.setState({ unreadChannels: unread, mentionCounts: mentions });
}

async function load() {
  clearTimeout(refreshTimer);
  try {
    const states = await api.getReadStates();
    fetched = new Map(states.map((state) => [state.channelId, state]));
    seeded.clear();
    for (const state of states) if (state.lastReadAt) noteRead(state.channelId, state.lastReadAt);
    seed();
    scheduleAck();
  } catch (e) {
    // A server from before read state: unread stays this device's own.
    dbg("chat", "Read states unavailable", e);
  }
}

/** Moves the read point to the message, if that moves it, over the gateway (or REST while it is down). */
function ack(channelId: string, { id, createdAt }: Seen) {
  const known = readTo.get(channelId);
  if (!fetched || (known !== undefined && createdAt <= known)) return;
  noteRead(channelId, createdAt);
  if (!gateway.send({ type: "ack", channelId, messageId: id })) {
    api.ackChannel(channelId, id).catch((e) => dbg("chat", `Marking ${channelId} read failed`, e));
  }
}

/** The newest message of the open channel, and of the open thread beside it. */
function lastMessages() {
  const { activeChannelId, messages } = useChatStore.getState();
  const threadView = useThreadStore.getState();
  const openThread = openThreadId(threadView);
  const lastIn = (list: Message[], open: string | null): Message | undefined => {
    const last = list[list.length - 1];
    return open && last?.channelId === open ? last : undefined;
  };
  return [lastIn(messages, activeChannelId), lastIn(threadView.messages, openThread)].filter(
    (last): last is Message => last !== undefined,
  );
}

/** Acks the open channel's and open thread's newest messages a moment from now, if the window then has focus. */
function scheduleAck() {
  clearTimeout(ackTimer);
  ackTimer = setTimeout(() => {
    if (!document.hasFocus()) return;
    for (const last of lastMessages()) ack(last.channelId, last);
  }, ACK_DELAY_MS);
}

/** Another device (or this one) read a channel: its badges clear if that covers what came; else they are asked for again. */
function handleReadState({ channelId, lastReadAt }: WSServerEventOf<"read_state">) {
  noteRead(channelId, lastReadAt);
  const latest = newestFromOthers.get(channelId);
  if (latest === undefined || latest <= lastReadAt) {
    useChatStore.getState().markChannelRead(channelId);
  } else if (fetched) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(load, REFRESH_DELAY_MS);
  }
}

async function newestIn(channelId: string): Promise<Seen | undefined> {
  const known = newest.get(channelId);
  if (known) return known;
  const snapshot = channelSnapshots.get(channelId)?.messages;
  const last = snapshot?.[snapshot.length - 1] ?? (await api.getMessages(channelId).then((page) => page.items[page.items.length - 1], () => undefined));
  return last && { id: last.id, createdAt: last.createdAt };
}

/** Marks channels read, here and on your other devices: their badges clear and the server's read point moves to each one's newest message. */
export async function markChannelsRead(channelIds: string[]) {
  const { markChannelRead } = useChatStore.getState();
  for (const id of channelIds) markChannelRead(id);
  if (!fetched) return;
  for (const id of channelIds) {
    const latest = await newestIn(id);
    if (latest) ack(id, latest);
  }
}

/** Forgets the signed-out person's read state. */
export function resetReadState() {
  clearTimeout(ackTimer);
  clearTimeout(refreshTimer);
  fetched = null;
  for (const map of [readTo, newest, newestFromOthers]) map.clear();
  seeded.clear();
}

useChatStore.subscribe((state, previous) => {
  if (state.channels !== previous.channels) seed();
  const last = state.messages[state.messages.length - 1];
  if (last === previous.messages[previous.messages.length - 1] && state.activeChannelId === previous.activeChannelId) return;
  if (last) noteNewest(last.channelId, last);
  scheduleAck();
});

// The thread panel, as the open channel: the threads it knows get their badges, and the open one is read.
useThreadStore.subscribe((state, previous) => {
  if (state.threads !== previous.threads) seed();
  const last = state.messages[state.messages.length - 1];
  if (last === previous.messages[previous.messages.length - 1] && state.panel === previous.panel) return;
  if (last) noteNewest(last.channelId, last);
  scheduleAck();
});

gateway.onConnect(() => void load());

gateway.on((event) => {
  if (event.type === "read_state") return handleReadState(event);
  if (event.type !== "message") return;
  const { message } = event;
  noteNewest(message.channelId, message);
  if (message.senderId !== useAuthStore.getState().user?.id) {
    const known = newestFromOthers.get(message.channelId);
    if (known === undefined || message.createdAt > known) newestFromOthers.set(message.channelId, message.createdAt);
  }
});

window.addEventListener("focus", scheduleAck);
