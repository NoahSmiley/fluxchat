import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Channel, Message, Thread, WSServerEvent } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getMessages: vi.fn(async () => ({ items: [], hasMore: false, cursor: null, reactions: [] })),
  getReactions: vi.fn(async () => []),
  getThreads: vi.fn(async () => ({ items: [], hasMore: false, cursor: null })),
  getThread: vi.fn(),
  createThread: vi.fn(),
  followThread: vi.fn(async () => undefined),
  unfollowThread: vi.fn(async () => undefined),
}));

const { gatewayHandlers } = vi.hoisted(() => ({ gatewayHandlers: [] as ((event: WSServerEvent) => void)[] }));
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    send: vi.fn(() => true),
    on: vi.fn((handler: (event: WSServerEvent) => void) => gatewayHandlers.push(handler)),
    onConnect: vi.fn(),
    getStatus: () => "open",
    onStatus: () => () => {},
  },
}));

vi.mock("@/lib/notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications.js")>()),
  playMessageSound: vi.fn(),
  showDesktopNotification: vi.fn(),
}));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { showDesktopNotification } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { activeThreadsOf, defaultThreadName, useThreadStore } from "@/stores/chat/threads.js";
import { useNotifStore } from "@/stores/notifications.js";

const general: Channel = {
  id: "general", serverId: "s1", name: "general", type: "text", bitrate: null, parentId: "cat", position: 0, isRoom: false,
  creatorId: null, isLocked: false, createdAt: "2026-01-01",
};
const elsewhere: Channel = { ...general, id: "elsewhere", name: "elsewhere", parentId: null };

const message = (id: string, channelId: string, senderId: string, content: string): Message => ({
  id, channelId, senderId, content, createdAt: "2026-12-07T09:00:00Z",
});

const thread = (overrides: Partial<Thread> = {}): Thread => ({
  id: "t1", serverId: "s1", parentChannelId: "general", name: "plans for friday", starterMessageId: "m1", creatorId: "u2",
  createdAt: "2026-12-07T09:00:00Z", lastMessageAt: "2026-12-07T09:00:00Z", messageCount: 0, archived: false, archivedAt: null,
  ...overrides,
});

function dispatch(event: WSServerEvent) {
  for (const handler of gatewayHandlers) handler(event);
}

const sent = () => vi.mocked(gateway.send).mock.calls.map(([event]) => event);
const CHAT = useChatStore.getState();
const THREADS = useThreadStore.getState();

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(api.getThreads).mockResolvedValue({ items: [thread()], hasMore: false, cursor: null });
  useChatStore.setState(CHAT, true);
  useThreadStore.setState(THREADS, true);
  useAuthStore.setState({ user: { id: "u1", email: "alice@test.com", username: "alice" } });
  useNotifStore.setState({ mutedChannels: {}, mutedCategories: {}, mutedMentionChannels: {}, mutedMentionCategories: {}, channelSettings: {}, categorySettings: {} });
  // Opening the server lists its active threads.
  useChatStore.setState({
    activeServerId: "s1", channels: [general, elsewhere], activeChannelId: "elsewhere", messagesLoad: "done",
    members: [{ userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "tim", image: null, bannerCss: null }],
  });
  await vi.waitFor(() => expect(useThreadStore.getState().threads.t1).toBeDefined());
  vi.mocked(gateway.send).mockClear();
});

describe("the open thread's own messages", () => {
  it("takes its messages, edits, reactions and deletions, and leaves the channel's alone", () => {
    useChatStore.setState({ activeChannelId: "general", messages: [message("m1", "general", "u2", "anyone up for friday?")] });
    useThreadStore.setState({ panel: { threadId: "t1" }, messagesLoad: "done" });

    dispatch({ type: "message", message: message("r1", "t1", "u2", "me") });
    dispatch({ type: "reaction_add", messageId: "r1", userId: "u2", emoji: "👍" });
    dispatch({ type: "message_edit", messageId: "r1", content: "me, after 8", editedAt: "2026-12-07T09:05:00Z" });

    expect(useThreadStore.getState().messages.map((m) => m.content)).toEqual(["me, after 8"]);
    expect(useThreadStore.getState().reactions.r1).toEqual([{ emoji: "👍", userIds: ["u2"] }]);
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]);

    dispatch({ type: "message_delete", messageId: "r1", channelId: "t1" });
    expect(useThreadStore.getState().messages).toEqual([]);
    // Read where it's open: no mark.
    expect(useChatStore.getState().unreadChannels.has("t1")).toBe(false);
  });
});

describe("unread and notifications", () => {
  it("a thread you follow is marked unread (not its channel) and notifies", () => {
    useThreadStore.setState({ following: { t1: true } });

    dispatch({ type: "message", message: message("r1", "t1", "u2", "bringing snacks") });

    const { unreadChannels } = useChatStore.getState();
    expect([...unreadChannels]).toEqual(["t1"]);
    expect(showDesktopNotification).toHaveBeenCalledWith("tim in plans for friday", "bringing snacks");
  });

  it("its channel's mute and do not disturb keep it quiet; a mention still counts", () => {
    useThreadStore.setState({ following: { t1: true } });
    useNotifStore.getState().muteChannel("general", -1);

    dispatch({ type: "message", message: message("r1", "t1", "u2", "bringing snacks") });
    dispatch({ type: "message", message: message("r2", "t1", "u2", "@alice you too?") });

    expect(useChatStore.getState().unreadChannels.has("t1")).toBe(false);
    expect(useChatStore.getState().mentionCounts.t1).toBe(1);
    expect(showDesktopNotification).not.toHaveBeenCalled();

    useNotifStore.getState().unmuteChannel("general");
    useChatStore.setState({ userStatuses: { u1: "dnd" } });
    dispatch({ type: "message", message: message("r3", "t1", "u2", "@alice?") });
    expect(showDesktopNotification).not.toHaveBeenCalled();
  });

  it("a thread you don't follow says nothing unless you're mentioned", () => {
    dispatch({ type: "message", message: message("r1", "t1", "u2", "bringing snacks") });
    expect(useChatStore.getState().unreadChannels.size).toBe(0);
    expect(useChatStore.getState().mentionCounts).toEqual({});
    expect(showDesktopNotification).not.toHaveBeenCalled();

    dispatch({ type: "message", message: message("r2", "t1", "u2", "@alice are you in?") });
    expect(useChatStore.getState().unreadChannels.size).toBe(0);
    expect(useChatStore.getState().mentionCounts).toEqual({ t1: 1 });
    expect(showDesktopNotification).toHaveBeenCalledWith("tim in plans for friday", "@alice are you in?");
  });

  it("posting in a thread follows it", () => {
    dispatch({ type: "message", message: message("r1", "t1", "u1", "I'm in") });
    expect(useThreadStore.getState().following).toEqual({ t1: true });
    expect(showDesktopNotification).not.toHaveBeenCalled();
  });
});

describe("thread events", () => {
  it("a new thread is listed under its channel, on its starter's line, and subscribed", () => {
    useThreadStore.setState({ threads: {} });
    useChatStore.setState({ activeChannelId: "general", messages: [message("m1", "general", "u2", "anyone up for friday?")] });

    dispatch({ type: "thread_created", thread: thread() });

    expect(activeThreadsOf(useThreadStore.getState().threads, "general").map((t) => t.id)).toEqual(["t1"]);
    expect(useChatStore.getState().messages[0].thread?.name).toBe("plans for friday");
    expect(sent()).toContainEqual({ type: "join_channel", channelId: "t1" });
    // Started by someone else: not followed. By you: followed.
    expect(useThreadStore.getState().following).toEqual({});
    dispatch({ type: "thread_created", thread: thread({ id: "t2", starterMessageId: null, creatorId: "u1" }) });
    expect(useThreadStore.getState().following).toEqual({ t2: true });
  });

  it("archived threads leave the channel's list, and come back with their next message", () => {
    useChatStore.setState({ activeChannelId: "general", messages: [message("m1", "general", "u2", "anyone up for friday?")] });
    dispatch({ type: "thread_update", thread: thread({ archived: true, archivedAt: "2026-12-10T09:00:00Z", messageCount: 4 }) });
    expect(activeThreadsOf(useThreadStore.getState().threads, "general")).toEqual([]);
    expect(useChatStore.getState().messages[0].thread?.messageCount).toBe(4);

    vi.mocked(api.getThread).mockResolvedValueOnce({ ...thread({ messageCount: 5 }), following: true, starterMessage: null });
    dispatch({ type: "thread_update", thread: thread({ messageCount: 5 }) });
    expect(activeThreadsOf(useThreadStore.getState().threads, "general").map((t) => t.id)).toEqual(["t1"]);
    expect(sent()).toContainEqual({ type: "join_channel", channelId: "t1" });
  });

  it("archiving ends following a thread and takes its marks away, so old threads leave no unread behind", () => {
    useThreadStore.setState({ following: { t1: true, t2: true } });
    useChatStore.setState({ unreadChannels: new Set(["t1", "t2"]), mentionCounts: { t1: 1 } });
    dispatch({ type: "thread_update", thread: thread({ archived: true, archivedAt: "2026-12-10T09:00:00Z", messageCount: 2 }) });
    expect(useThreadStore.getState().following).toEqual({ t2: true });
    expect(useChatStore.getState()).toMatchObject({ unreadChannels: new Set(["t2"]), mentionCounts: {} });

    // Another update while archived (a rename) changes nothing more.
    useThreadStore.setState({ following: { t1: true, t2: true } });
    dispatch({ type: "thread_update", thread: thread({ name: "renamed", archived: true, archivedAt: "2026-12-10T09:00:00Z", messageCount: 2 }) });
    expect(useThreadStore.getState().following).toEqual({ t1: true, t2: true });
  });

  it("a server's cleanup setting follows server_updated", () => {
    useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "u1", createdAt: "", role: "owner", threadCleanup: true }] });
    dispatch({ type: "server_updated", serverId: "s1", name: "flux", threadCleanup: false });
    expect(useChatStore.getState().servers[0]).toMatchObject({ name: "flux", threadCleanup: false });
    // An older server says nothing about it: it stays as it was.
    dispatch({ type: "server_updated", serverId: "s1", name: "friends" });
    expect(useChatStore.getState().servers[0]).toMatchObject({ name: "friends", threadCleanup: false });
  });

  it("a deleted thread goes, with its line, its marks and the panel showing it", () => {
    useChatStore.setState({
      activeChannelId: "general", messages: [{ ...message("m1", "general", "u2", "anyone up for friday?"), thread: thread() }],
      unreadChannels: new Set(["t1"]), mentionCounts: { t1: 2 },
    });
    useThreadStore.setState({ panel: { threadId: "t1" }, following: { t1: true } });

    dispatch({ type: "thread_deleted", threadId: "t1", parentChannelId: "general", serverId: "s1", starterMessageId: "m1" });

    expect(useThreadStore.getState()).toMatchObject({ threads: {}, following: {}, panel: null });
    expect(useChatStore.getState().messages[0].thread).toBeUndefined();
    expect(useChatStore.getState()).toMatchObject({ unreadChannels: new Set(), mentionCounts: {} });
  });
});

describe("opening and starting", () => {
  it("opening a thread opens its channel beside it, loads its own page and marks it read", async () => {
    useChatStore.setState({ unreadChannels: new Set(["t1"]) });
    vi.mocked(api.getMessages).mockImplementation(async (channelId) => (channelId === "t1"
      ? { items: [message("r1", "t1", "u2", "me")], hasMore: false, cursor: null, reactions: [{ id: "x", messageId: "r1", userId: "u1", emoji: "🎉", createdAt: "" }] }
      : { items: [], hasMore: false, cursor: null, reactions: [] }));
    vi.mocked(api.getThread).mockResolvedValue({ ...thread(), following: true, starterMessage: message("m1", "general", "u2", "anyone up for friday?") });

    await useThreadStore.getState().openThread("t1");

    expect(useChatStore.getState().activeChannelId).toBe("general");
    expect(useChatStore.getState().unreadChannels.has("t1")).toBe(false);
    const state = useThreadStore.getState();
    expect(state.panel).toEqual({ threadId: "t1" });
    expect(state.messages.map((m) => m.id)).toEqual(["r1"]);
    expect(state.reactions.r1).toEqual([{ emoji: "🎉", userIds: ["u1"] }]);
    await vi.waitFor(() => expect(useThreadStore.getState().starter?.id).toBe("m1"));
    expect(useThreadStore.getState().following).toEqual({ t1: true });
    expect(sent()).toContainEqual({ type: "join_channel", channelId: "t1" });

    // Another channel takes the panel's place.
    await useChatStore.getState().selectChannel("elsewhere");
    expect(useThreadStore.getState().panel).toBeNull();
  });

  it("starting one sends its first message to it, named as typed or by its message", async () => {
    const from = message("m2", "general", "u2", "> @maya: what time?\nranked at 9, who's in");
    useThreadStore.setState({ threads: {} });
    useChatStore.setState({ activeChannelId: "general" });
    vi.mocked(api.createThread).mockResolvedValueOnce({ ...thread({ id: "t9", starterMessageId: "m2", name: "ranked at 9, who's in", creatorId: "u1" }), following: true });

    useThreadStore.getState().startThread(from);
    expect(defaultThreadName(from)).toBe("ranked at 9, who's in");
    expect(await useThreadStore.getState().sendMessage("I'm in")).toBe(true);

    expect(api.createThread).toHaveBeenCalledWith("general", "m2", "ranked at 9, who's in");
    expect(useThreadStore.getState().panel).toEqual({ threadId: "t9" });
    expect(useThreadStore.getState().following).toEqual({ t9: true });
    expect(sent()).toContainEqual({ type: "send_message", channelId: "t9", content: "I'm in" });

    // A message that has a thread opens it instead.
    vi.mocked(api.getMessages).mockResolvedValue({ items: [], hasMore: false, cursor: null, reactions: [] });
    vi.mocked(api.getThread).mockResolvedValue({ ...thread(), starterMessage: null });
    useThreadStore.getState().startThread({ ...message("m1", "general", "u2", "anyone up for friday?"), thread: thread() });
    await vi.waitFor(() => expect(useThreadStore.getState().panel).toEqual({ threadId: "t1" }));
    expect(api.createThread).toHaveBeenCalledTimes(1);
  });
});
