import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Channel, Message, ReadState, Thread, WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getReadStates: vi.fn(),
  ackChannel: vi.fn(() => Promise.resolve()),
  getMessages: vi.fn(),
  getStoredToken: vi.fn(() => null),
  getSession: vi.fn(() => Promise.resolve(null)),
}));

const { gatewayHandlers, connectHandlers } = vi.hoisted(() => ({
  gatewayHandlers: [] as ((event: WSServerEvent) => void)[],
  connectHandlers: [] as (() => void)[],
}));
vi.mock("../../lib/ws.js", () => ({
  gateway: {
    send: vi.fn(() => true),
    on: vi.fn((handler: (event: WSServerEvent) => void) => gatewayHandlers.push(handler)),
    onConnect: vi.fn((handler: () => void) => connectHandlers.push(handler)),
  },
}));

vi.mock("../../lib/notifications.js", () => ({
  playMessageSound: vi.fn(),
  showDesktopNotification: vi.fn(),
  shouldNotifyChannel: vi.fn(() => false),
  shouldNotifyThread: vi.fn(() => false),
}));

vi.mock("../crypto.js", () => ({
  useCryptoStore: {
    getState: vi.fn(() => ({ initialize: vi.fn(() => Promise.resolve()), dmsOpened: vi.fn() })),
    subscribe: vi.fn(),
  },
}));

vi.mock("../voice/store.js", () => ({ useVoiceStore: { getState: () => ({ connectedChannelId: null }) } }));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { markChannelsRead, useChatStore } from "@/stores/chat/index.js";
import { channelSnapshots } from "@/stores/chat/store.js";
import { resetReadState } from "@/stores/chat/readState.js";
import { useThreadStore } from "@/stores/chat/threads.js";
import { useNotifStore } from "@/stores/notifications.js";

const mockedApi = vi.mocked(api);
const mockedSend = vi.mocked(gateway.send);

function channel(id: string, overrides: Partial<Channel> = {}): Channel {
  return {
    id, serverId: "s1", name: id, type: "text", bitrate: null, parentId: null, position: 0,
    isRoom: false, creatorId: null, isLocked: false, createdAt: "2026-01-01T00:00:00Z", ...overrides,
  };
}

function message(id: string, channelId: string, createdAt: string, senderId = "u2"): Message {
  return { id, channelId, senderId, content: "hi", createdAt };
}

function thread(id: string, parentChannelId: string): Thread {
  return {
    id, serverId: "s1", parentChannelId, name: id, starterMessageId: null, creatorId: "u2",
    createdAt: "2026-12-07T10:00:00Z", lastMessageAt: "2026-12-07T10:00:00Z", messageCount: 1, archived: false, archivedAt: null,
  };
}

function state(channelId: string, overrides: Partial<ReadState> = {}): ReadState {
  return { channelId, lastReadAt: null, lastReadMessageId: null, unread: false, mentions: 0, ...overrides };
}

function dispatch(event: WSServerEvent) {
  for (const handler of gatewayHandlers) handler(event);
}

/** The gateway connects and the server's read states come in. */
async function connect(states: ReadState[]) {
  mockedApi.getReadStates.mockResolvedValue(states);
  for (const handler of connectHandlers) handler();
  await vi.waitFor(() => expect(mockedApi.getReadStates).toHaveBeenCalled());
  await Promise.resolve();
  await Promise.resolve();
}

const acks = () => mockedSend.mock.calls.map(([event]) => event).filter((event) => event.type === "ack");

const T1 = "2026-12-07T10:00:01.000000+00:00";
const T2 = "2026-12-07T10:00:02.000000+00:00";
const T3 = "2026-12-07T10:00:03.000000+00:00";

let focused = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mockedSend.mockReturnValue(true);
  resetReadState();
  channelSnapshots.clear();
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  useAuthStore.setState({ user: { id: "u1", username: "me", email: "me@x", image: null } as never });
  useNotifStore.setState({
    channelSettings: {}, categorySettings: {}, mutedChannels: {}, mutedCategories: {},
    mutedMentionChannels: {}, mutedMentionCategories: {}, defaultChannelSetting: "only_mentions",
  });
  useChatStore.setState({
    channels: [], messages: [], activeChannelId: null, unreadChannels: new Set(), mentionCounts: {},
  });
  useThreadStore.setState({ threads: {}, following: {}, panel: null, messages: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("read state from the server", () => {
  it("sets the sidebar's badges on connect, as live messages set them", async () => {
    useNotifStore.setState({
      mutedChannels: { quiet: -1 },
      mutedCategories: { muted: -1 },
      mutedMentionChannels: { hushed: true },
    });
    useChatStore.setState({
      channels: [
        channel("open"), channel("news"), channel("quiet"), channel("hushed"), channel("inside", { parentId: "muted" }),
        channel("muted", { type: "category" }), channel("room", { type: "voice" }), channel("read"),
      ],
      activeChannelId: "open",
      // A stale badge the server says is read.
      unreadChannels: new Set(["read"]),
      mentionCounts: { read: 3 },
    });

    await connect([
      state("open", { unread: true, mentions: 1 }),
      state("news", { unread: true, mentions: 2 }),
      state("quiet", { unread: true, mentions: 1 }),
      state("hushed", { unread: true, mentions: 4 }),
      state("inside", { unread: true }),
      state("read", { lastReadAt: T1, lastReadMessageId: "m1" }),
      state("a-dm", { unread: true, mentions: 5 }),
    ]);

    const { unreadChannels, mentionCounts } = useChatStore.getState();
    // Muted channels show no dot, but their mentions count unless mentions are muted too; the open
    // channel is being read; a DM isn't in the sidebar.
    expect([...unreadChannels].sort()).toEqual(["hushed", "news"]);
    expect(mentionCounts).toEqual({ news: 2, quiet: 1 });
  });

  it("sets the badges of channels that load after the read states", async () => {
    await connect([state("later", { unread: true, mentions: 1 })]);
    expect(useChatStore.getState().unreadChannels.size).toBe(0);

    useChatStore.setState({ channels: [channel("later")] });
    expect(useChatStore.getState().unreadChannels).toEqual(new Set(["later"]));
    expect(useChatStore.getState().mentionCounts).toEqual({ later: 1 });

    // Once per fetch: a live message read meanwhile isn't undone by the channel list changing.
    useChatStore.getState().markChannelRead("later");
    useChatStore.setState({ channels: [channel("later"), channel("other")] });
    expect(useChatStore.getState().unreadChannels.size).toBe(0);
  });

  it("acks the open channel's newest message a second after, with focus, when it moves the read point", async () => {
    await connect([state("ch1", { lastReadAt: T1, lastReadMessageId: "m1" })]);
    useChatStore.setState({
      channels: [channel("ch1")],
      activeChannelId: "ch1",
      messages: [message("m1", "ch1", T1), message("m2", "ch1", T2)],
    });

    vi.advanceTimersByTime(999);
    expect(acks()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(acks()).toEqual([{ type: "ack", channelId: "ch1", messageId: "m2" }]);

    // Nothing new: nothing to ack, on focus or otherwise.
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(2_000);
    expect(acks()).toHaveLength(1);

    // A message arriving while the window is in the background waits for it to come back.
    focused = false;
    useChatStore.setState({ messages: [message("m1", "ch1", T1), message("m2", "ch1", T2), message("m3", "ch1", T3)] });
    vi.advanceTimersByTime(2_000);
    expect(acks()).toHaveLength(1);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(1_000);
    expect(acks()).toEqual([
      { type: "ack", channelId: "ch1", messageId: "m2" },
      { type: "ack", channelId: "ch1", messageId: "m3" },
    ]);
  });

  it("doesn't ack what is already read, and acks over REST while the gateway is down", async () => {
    await connect([state("ch1", { lastReadAt: T2, lastReadMessageId: "m2" }), state("ch2")]);
    useChatStore.setState({
      channels: [channel("ch1"), channel("ch2")],
      activeChannelId: "ch1",
      messages: [message("m1", "ch1", T1), message("m2", "ch1", T2)],
    });
    vi.advanceTimersByTime(1_000);
    expect(acks()).toEqual([]);

    mockedSend.mockReturnValue(false);
    useChatStore.setState({ activeChannelId: "ch2", messages: [message("m5", "ch2", T1)] });
    vi.advanceTimersByTime(1_000);
    expect(mockedApi.ackChannel).toHaveBeenCalledWith("ch2", "m5");
  });

  it("acks nothing against a server that keeps no read state", async () => {
    mockedApi.getReadStates.mockRejectedValue(new Error("404"));
    for (const handler of connectHandlers) handler();
    await vi.waitFor(() => expect(mockedApi.getReadStates).toHaveBeenCalled());
    useChatStore.setState({ channels: [channel("ch1")], activeChannelId: "ch1", messages: [message("m1", "ch1", T1)] });
    vi.advanceTimersByTime(2_000);
    expect(acks()).toEqual([]);
    expect(mockedApi.ackChannel).not.toHaveBeenCalled();
  });

  it("clears a channel read on another device, unless something came after", async () => {
    await connect([state("ch2", { unread: true, mentions: 2 }), state("ch3", { unread: true, mentions: 1 })]);
    useChatStore.setState({ channels: [channel("ch2"), channel("ch3")] });
    expect(useChatStore.getState().mentionCounts).toEqual({ ch2: 2, ch3: 1 });

    dispatch({ type: "read_state", channelId: "ch2", lastReadAt: T2, lastReadMessageId: "m2" });
    expect(useChatStore.getState().unreadChannels).toEqual(new Set(["ch3"]));
    expect(useChatStore.getState().mentionCounts).toEqual({ ch3: 1 });

    // Someone wrote in ch3 after where the phone read to: the counts are asked for again.
    dispatch({ type: "message", message: message("m9", "ch3", T3) });
    mockedApi.getReadStates.mockClear();
    mockedApi.getReadStates.mockResolvedValue([state("ch3", { unread: true, mentions: 1, lastReadAt: T2 })]);
    dispatch({ type: "read_state", channelId: "ch3", lastReadAt: T2, lastReadMessageId: "m2" });
    expect(useChatStore.getState().unreadChannels.has("ch3")).toBe(true);
    vi.advanceTimersByTime(500);
    expect(mockedApi.getReadStates).toHaveBeenCalledTimes(1);
  });

  it("live messages count on top of the server's counts", async () => {
    await connect([state("ch2", { unread: true, mentions: 1 })]);
    useChatStore.setState({ channels: [channel("ch2"), channel("ch1")], activeChannelId: "ch1" });
    dispatch({ type: "message", message: { ...message("m4", "ch2", T3), content: "@me look" } });
    expect(useChatStore.getState().mentionCounts).toEqual({ ch2: 2 });
  });

  it("marking channels read moves the server's read point to their newest messages", async () => {
    await connect([state("ch2", { unread: true }), state("ch3", { unread: true })]);
    useChatStore.setState({ channels: [channel("ch2"), channel("ch3")] });
    // ch2's newest came live; ch3's is asked for.
    dispatch({ type: "message", message: message("m7", "ch2", T3) });
    mockedApi.getMessages.mockResolvedValue({
      items: [message("m1", "ch3", T1), message("m2", "ch3", T2)], cursor: null, hasMore: false,
    } as never);

    await markChannelsRead(["ch2", "ch3"]);
    expect(useChatStore.getState().unreadChannels.size).toBe(0);
    expect(acks()).toEqual([
      { type: "ack", channelId: "ch2", messageId: "m7" },
      { type: "ack", channelId: "ch3", messageId: "m2" },
    ]);
  });

  it("threads take their badges from the server too, by their channel's mutes", async () => {
    useNotifStore.setState({ mutedChannels: { quiet: -1 } });
    useChatStore.setState({ channels: [channel("general"), channel("quiet")] });
    await connect([
      // The server counts a thread unread only for its followers.
      state("t-followed", { unread: true, mentions: 1 }),
      state("t-other", { unread: false, mentions: 2 }),
      state("t-quiet", { unread: true, mentions: 1 }),
    ]);
    useThreadStore.setState({
      threads: {
        "t-followed": thread("t-followed", "general"),
        "t-other": thread("t-other", "general"),
        "t-quiet": thread("t-quiet", "quiet"),
      },
    });
    expect([...useChatStore.getState().unreadChannels].sort()).toEqual(["t-followed"]);
    expect(useChatStore.getState().mentionCounts).toEqual({ "t-followed": 1, "t-other": 2, "t-quiet": 1 });
  });

  it("reading the open thread acks its newest message, beside its channel's", async () => {
    await connect([state("general", { lastReadAt: T2, lastReadMessageId: "m2" }), state("t1")]);
    useChatStore.setState({ channels: [channel("general")], activeChannelId: "general", messages: [message("m2", "general", T2)] });
    useThreadStore.setState({
      threads: { t1: thread("t1", "general") },
      panel: { threadId: "t1" },
      messages: [message("r1", "t1", T1), message("r2", "t1", T3)],
    });
    vi.advanceTimersByTime(1_000);
    expect(acks()).toEqual([{ type: "ack", channelId: "t1", messageId: "r2" }]);
  });
});
