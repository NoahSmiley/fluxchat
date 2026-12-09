import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Channel, Message, WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getServers: vi.fn(),
  getChannels: vi.fn(),
  getServerMembers: vi.fn(),
  getCustomEmojis: vi.fn(),
  getMessages: vi.fn(),
  getReactions: vi.fn(),
  searchServerMessages: vi.fn(),
  updateServer: vi.fn(),
  leaveServer: vi.fn(),
  getDMChannels: vi.fn(async () => []),
  uploadFile: vi.fn(),
  getStoredToken: vi.fn(() => null),
  getSession: vi.fn(() => Promise.resolve(null)),
}));

const { gatewayHandlers } = vi.hoisted(() => ({ gatewayHandlers: [] as ((event: WSServerEvent) => void)[] }));
vi.mock("../../lib/ws.js", () => ({
  gateway: {
    // Went out, unless a test says the gateway is down.
    send: vi.fn(() => true),
    on: vi.fn((handler: (event: WSServerEvent) => void) => gatewayHandlers.push(handler)),
    onConnect: vi.fn(),
  },
}));

vi.mock("../../lib/notifications.js", () => ({
  playMessageSound: vi.fn(),
  showDesktopNotification: vi.fn(),
  shouldNotifyChannel: vi.fn(() => false),
}));

vi.mock("../crypto.js", () => ({
  useCryptoStore: {
    getState: vi.fn(() => ({
      initialize: vi.fn(() => Promise.resolve()),
      dmsOpened: vi.fn(),
    })),
    subscribe: vi.fn(),
  },
}));

const { voice } = vi.hoisted(() => ({
  voice: { connectedChannelId: null as string | null, joinVoiceChannel: vi.fn(), leaveVoiceChannel: vi.fn(), applyBitrate: vi.fn() },
}));
vi.mock("../voice/store.js", () => ({ useVoiceStore: { getState: () => voice } }));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore, prefetchServers } from "@/stores/chat/index.js";
import { channelSnapshots, serverSnapshots } from "@/stores/chat/store.js";
import { useNotifStore } from "@/stores/notifications.js";
import { useDMStore } from "@/stores/dm/store.js";

const mockedApi = vi.mocked(api);
const mockedGateway = vi.mocked(gateway);

function dispatch(event: WSServerEvent) {
  for (const handler of gatewayHandlers) handler(event);
}

function channel(overrides: Partial<Channel> & Pick<Channel, "id">): Channel {
  return {
    serverId: "s1",
    name: overrides.id,
    type: "text",
    bitrate: null,
    parentId: null,
    position: 0,
    isRoom: false,
    creatorId: null,
    isLocked: false,
    createdAt: "2024-01-01",
    ...overrides,
  };
}

function message(overrides: Partial<Message> & Pick<Message, "id">): Message {
  return { channelId: "ch1", senderId: "u2", content: "hi", createdAt: "2024-01-01T00:00:00Z", ...overrides };
}

const INITIAL = useChatStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  voice.connectedChannelId = null;
  channelSnapshots.clear();
  serverSnapshots.clear();
  useChatStore.setState(INITIAL, true);
  useAuthStore.setState({ user: { id: "u1", email: "a@test.com", username: "alice" } });
  useNotifStore.setState({ mutedChannels: {}, mutedCategories: {}, mutedMentionChannels: {}, mutedMentionCategories: {} });
});

describe("actions", () => {
  it("sendMessage sends the text, or a space with attachments, and clears them", () => {
    useChatStore.setState({ activeChannelId: "ch1" });
    expect(useChatStore.getState().sendMessage("Hello world")).toBe(true);
    useChatStore.setState({
      pendingAttachments: [{ id: "a1", filename: "f.png", contentType: "image/png", size: 1 }],
      uploadProgress: { "f.png": 100 },
    });

    expect(useChatStore.getState().sendMessage("")).toBe(true);

    expect(mockedGateway.send.mock.calls.map(([event]) => event)).toEqual([
      { type: "send_message", channelId: "ch1", content: "Hello world" },
      { type: "send_message", channelId: "ch1", content: " ", attachmentIds: ["a1"] },
    ]);
    expect(useChatStore.getState()).toMatchObject({ pendingAttachments: [], uploadProgress: {} });
  });

  it("sendMessage says when the gateway is down and keeps the attachments for another try", () => {
    const attachments = [{ id: "a1", filename: "f.png", contentType: "image/png", size: 1 }];
    useChatStore.setState({ activeChannelId: "ch1", pendingAttachments: attachments, uploadProgress: { "f.png": 100 } });
    mockedGateway.send.mockReturnValueOnce(false);

    expect(useChatStore.getState().sendMessage("is anyone getting this?")).toBe(false);

    expect(useChatStore.getState()).toMatchObject({ pendingAttachments: attachments, uploadProgress: { "f.png": 100 } });
  });

  it("sendMessage sends nothing without a channel or anything to send", () => {
    useChatStore.getState().sendMessage("Hello");
    useChatStore.setState({ activeChannelId: "ch1" });
    useChatStore.getState().sendMessage("   ");

    expect(mockedGateway.send).not.toHaveBeenCalled();
  });

  it("editMessage, deleteMessage and addReaction go through the gateway", () => {
    useChatStore.getState().editMessage("msg1", "Updated content");
    useChatStore.getState().deleteMessage("msg1");
    useChatStore.getState().addReaction("msg1", "👍");
    useChatStore.getState().suppressEmbeds("msg1");

    expect(mockedGateway.send.mock.calls.map(([event]) => event)).toEqual([
      { type: "edit_message", messageId: "msg1", content: "Updated content" },
      { type: "delete_message", messageId: "msg1" },
      { type: "add_reaction", messageId: "msg1", emoji: "👍" },
      { type: "suppress_embeds", messageId: "msg1" },
    ]);
  });

  it("setMyStatus sends the status and records it on the auth user", () => {
    useChatStore.getState().setMyStatus("idle");

    expect(mockedGateway.send).toHaveBeenCalledWith({ type: "update_status", status: "idle" });
    expect(useAuthStore.getState().user?.status).toBe("idle");
  });

  it("markChannelRead clears unread state and is a no-op when already read", () => {
    useChatStore.setState({ unreadChannels: new Set(["ch1", "ch2"]), mentionCounts: { ch1: 2 } });

    useChatStore.getState().markChannelRead("ch1");
    const after = useChatStore.getState();
    useChatStore.getState().markChannelRead("ch1");

    expect([...after.unreadChannels]).toEqual(["ch2"]);
    expect(after.mentionCounts).toEqual({});
    expect(useChatStore.getState()).toBe(after);
  });
});

describe("selectChannel", () => {
  beforeEach(() => {
    useChatStore.setState({ activeServerId: "s1", channels: [channel({ id: "ch1" }), channel({ id: "ch2" })] });
  });

  it("clears unread state and loads messages and reactions", async () => {
    useChatStore.setState({ unreadChannels: new Set(["ch1", "ch2"]) });
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1" })], hasMore: true, cursor: "c" });
    mockedApi.getReactions.mockResolvedValue([{ id: "r", messageId: "m1", userId: "u2", emoji: "👍", createdAt: "" }]);

    await useChatStore.getState().selectChannel("ch1");

    const state = useChatStore.getState();
    expect(state.unreadChannels.has("ch1")).toBe(false);
    expect(state.unreadChannels.has("ch2")).toBe(true);
    expect(state.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(state.reactions).toEqual({ m1: [{ emoji: "👍", userIds: ["u2"] }] });
    expect(mockedGateway.send).toHaveBeenCalledWith({ type: "join_channel", channelId: "ch1" });
  });

  it("ignores a response that arrives after switching channels", async () => {
    let resolveFirst!: (page: { items: Message[]; hasMore: boolean; cursor: null }) => void;
    mockedApi.getMessages
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ items: [message({ id: "m2", channelId: "ch2" })], hasMore: false, cursor: null });
    mockedApi.getReactions.mockResolvedValue([]);

    const first = useChatStore.getState().selectChannel("ch1");
    await useChatStore.getState().selectChannel("ch2");
    resolveFirst({ items: [message({ id: "m1" })], hasMore: false, cursor: null });
    await first;

    expect(useChatStore.getState().activeChannelId).toBe("ch2");
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m2"]);
  });

  it("asks for the page before switching the view, and for reactions before showing the messages", async () => {
    const order: string[] = [];
    mockedApi.getMessages.mockImplementationOnce(async () => {
      order.push(`messages asked, showing ${useChatStore.getState().activeChannelId}`);
      return { items: [message({ id: "m1" })], hasMore: false, cursor: null };
    });
    mockedApi.getReactions.mockImplementationOnce(async () => {
      order.push(`reactions asked, ${useChatStore.getState().messages.length} messages shown`);
      return [];
    });
    useChatStore.setState({ activeChannelId: null, messages: [] });

    await useChatStore.getState().selectChannel("ch1");

    expect(order).toEqual(["messages asked, showing null", "reactions asked, 0 messages shown"]);
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("keeps what the snapshot shows when the refetch brings it back unchanged", async () => {
    const shown = [message({ id: "m1" }), message({ id: "m2", content: "before" })];
    const shownReactions = { m1: [{ emoji: "👍", userIds: ["u2"] }] };
    useChatStore.setState({ activeChannelId: "ch1", messages: shown, reactions: shownReactions, messagesLoad: "done" });
    mockedApi.getMessages.mockReturnValueOnce(new Promise(() => {}));
    void useChatStore.getState().selectChannel("ch2");

    // Back to ch1: the same messages come back as new objects, one of them edited meanwhile.
    mockedApi.getMessages.mockResolvedValueOnce({
      items: [message({ id: "m1" }), message({ id: "m2", content: "after", editedAt: "2026-01-02T00:00:00Z" })],
      hasMore: false,
      cursor: null,
    });
    mockedApi.getReactions.mockResolvedValueOnce([{ id: "r", messageId: "m1", userId: "u2", emoji: "👍", createdAt: "" }]);
    await useChatStore.getState().selectChannel("ch1");

    const { messages, reactions } = useChatStore.getState();
    expect(messages[0]).toBe(shown[0]);
    expect(messages[1]).not.toBe(shown[1]);
    expect(messages[1].content).toBe("after");
    expect(reactions).toBe(shownReactions);
  });
});

describe("a channel's first page", () => {
  beforeEach(() => {
    useChatStore.setState({ activeServerId: "s1", channels: [channel({ id: "ch1" }), channel({ id: "ch2" })] });
    mockedApi.getReactions.mockResolvedValue([]);
  });
  const page = (...items: Message[]) => ({ items, hasMore: false, cursor: null });

  it("is loading until it's in, then done", async () => {
    let answer!: (p: ReturnType<typeof page>) => void;
    mockedApi.getMessages.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));

    const opening = useChatStore.getState().selectChannel("ch1");
    expect(useChatStore.getState()).toMatchObject({ activeChannelId: "ch1", messagesLoad: "loading", messages: [] });
    answer(page(message({ id: "m1" })));
    await opening;

    expect(useChatStore.getState()).toMatchObject({ messagesLoad: "done", hasMoreMessages: false });
  });

  it("is an error when it fails, which Retry asks again for", async () => {
    mockedApi.getMessages.mockRejectedValueOnce(new Error("database is locked")).mockResolvedValueOnce(page(message({ id: "m1" })));

    await useChatStore.getState().selectChannel("ch1");
    expect(useChatStore.getState()).toMatchObject({ messagesLoad: "error", messages: [] });

    await useChatStore.getState().retryMessages();
    expect(mockedApi.getMessages).toHaveBeenLastCalledWith("ch1");
    expect(useChatStore.getState().messagesLoad).toBe("done");
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("leaves a channel's snapshot on screen when refreshing it fails", async () => {
    mockedApi.getMessages.mockResolvedValueOnce(page(message({ id: "m1" }))).mockReturnValueOnce(new Promise(() => {}));
    await useChatStore.getState().selectChannel("ch1");
    void useChatStore.getState().selectChannel("ch2");

    mockedApi.getMessages.mockRejectedValueOnce(new Error("offline"));
    await useChatStore.getState().selectChannel("ch1");

    expect(useChatStore.getState()).toMatchObject({ messagesLoad: "done" });
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("keeps no snapshot of a channel whose page failed: coming back loads it again", async () => {
    mockedApi.getMessages.mockRejectedValueOnce(new Error("database is locked")).mockReturnValueOnce(new Promise(() => {}));
    await useChatStore.getState().selectChannel("ch1");
    void useChatStore.getState().selectChannel("ch2");

    mockedApi.getMessages.mockReturnValueOnce(new Promise(() => {}));
    void useChatStore.getState().selectChannel("ch1");

    expect(useChatStore.getState()).toMatchObject({ activeChannelId: "ch1", messagesLoad: "loading", messages: [] });
    expect(mockedApi.getMessages).toHaveBeenCalledTimes(3);
  });

  it("opens again, loading, a channel left before its page came in", async () => {
    mockedApi.getMessages.mockRejectedValueOnce(new Error("database is locked"));
    await useChatStore.getState().selectChannel("ch2");
    useChatStore.getState().leaveServerView();

    mockedApi.getChannels.mockResolvedValue([channel({ id: "ch1" }), channel({ id: "ch2" })]);
    mockedApi.getServerMembers.mockResolvedValue([]);
    mockedApi.getCustomEmojis.mockResolvedValue([]);
    mockedApi.getMessages.mockResolvedValueOnce(page(message({ id: "m2", channelId: "ch2" })));
    await useChatStore.getState().selectServer("s1");
    await vi.waitFor(() => expect(useChatStore.getState().messagesLoad).toBe("done"));

    expect(useChatStore.getState().activeChannelId).toBe("ch2");
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m2"]);
  });
});

describe("loadMoreMessages", () => {
  it("prepends older messages", async () => {
    useChatStore.setState({ activeChannelId: "ch1", hasMoreMessages: true, messageCursor: "c1", messages: [message({ id: "m2" })] });
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1" })], hasMore: false, cursor: null });
    mockedApi.getReactions.mockResolvedValue([]);

    await useChatStore.getState().loadMoreMessages();

    expect(mockedApi.getMessages).toHaveBeenCalledWith("ch1", "c1");
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(useChatStore.getState().hasMoreMessages).toBe(false);
  });

  it("loads the older page's reactions, keeping those already shown", async () => {
    const shown = { m3: [{ emoji: "🎉", userIds: ["u1"] }] };
    useChatStore.setState({
      activeChannelId: "ch1", hasMoreMessages: true, messageCursor: "c1", messages: [message({ id: "m3" })], reactions: shown,
    });
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1" }), message({ id: "m2" })], hasMore: true, cursor: "c0" });
    mockedApi.getReactions.mockResolvedValue([
      { id: "r1", messageId: "m1", userId: "u2", emoji: "👍", createdAt: "" },
      { id: "r2", messageId: "m1", userId: "u3", emoji: "👍", createdAt: "" },
    ]);

    await useChatStore.getState().loadMoreMessages();

    expect(mockedApi.getReactions).toHaveBeenCalledWith(["m1", "m2"]);
    const { reactions } = useChatStore.getState();
    expect(reactions).toEqual({ m1: [{ emoji: "👍", userIds: ["u2", "u3"] }], m3: shown.m3 });
    expect(reactions.m3).toBe(shown.m3);
  });

  it("shows an older page together with its reactions, so its rows don't grow after", async () => {
    useChatStore.setState({ activeChannelId: "ch1", hasMoreMessages: true, messageCursor: "c1", messages: [message({ id: "m2" })] });
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1" })], hasMore: false, cursor: null });
    mockedApi.getReactions.mockResolvedValue([{ id: "r1", messageId: "m1", userId: "u2", emoji: "👍", createdAt: "" }]);
    const shown: string[] = [];
    const unsubscribe = useChatStore.subscribe((s) => {
      if (s.messages.some((m) => m.id === "m1")) shown.push(s.reactions.m1 ? "with reactions" : "without");
    });

    await useChatStore.getState().loadMoreMessages();
    unsubscribe();

    expect(shown).toEqual(["with reactions"]);
  });

  it("takes an older page's reactions from the page, without asking again", async () => {
    useChatStore.setState({ activeChannelId: "ch1", hasMoreMessages: true, messageCursor: "c1", messages: [message({ id: "m2" })] });
    mockedApi.getMessages.mockResolvedValue({
      items: [message({ id: "m1" })], hasMore: false, cursor: null,
      reactions: [{ id: "r1", messageId: "m1", userId: "u2", emoji: "👍", createdAt: "" }],
    });

    await useChatStore.getState().loadMoreMessages();

    expect(mockedApi.getReactions).not.toHaveBeenCalled();
    expect(useChatStore.getState().reactions.m1).toEqual([{ emoji: "👍", userIds: ["u2"] }]);
  });

  it("shows a channel's first page with the reactions it brings, in one step", async () => {
    useChatStore.setState({ activeServerId: "s1", channels: [channel({ id: "ch1" })] });
    mockedApi.getMessages.mockResolvedValue({
      items: [message({ id: "m1" })], hasMore: false, cursor: null,
      reactions: [{ id: "r1", messageId: "m1", userId: "u2", emoji: "🎉", createdAt: "" }],
    });
    const shown: string[] = [];
    const unsubscribe = useChatStore.subscribe((s) => {
      if (s.messages.some((m) => m.id === "m1")) shown.push(s.reactions.m1 ? "with reactions" : "without");
    });

    await useChatStore.getState().selectChannel("ch1");
    unsubscribe();

    expect(mockedApi.getReactions).not.toHaveBeenCalled();
    expect(shown[0]).toBe("with reactions");
  });

  it("shows an older page without reactions when they can't be had", async () => {
    useChatStore.setState({ activeChannelId: "ch1", hasMoreMessages: true, messageCursor: "c1", messages: [message({ id: "m2" })] });
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1" })], hasMore: false, cursor: null });
    mockedApi.getReactions.mockRejectedValue(new Error("offline"));

    await useChatStore.getState().loadMoreMessages();

    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(useChatStore.getState().loadingMessages).toBe(false);
  });

  it("drops the page if the channel changed meanwhile", async () => {
    let resolvePage!: (page: { items: Message[]; hasMore: boolean; cursor: null }) => void;
    mockedApi.getMessages.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));
    useChatStore.setState({ activeChannelId: "ch1", hasMoreMessages: true, messages: [message({ id: "m2" })] });

    const loading = useChatStore.getState().loadMoreMessages();
    useChatStore.setState({ activeChannelId: "ch2", messages: [], loadingMessages: false });
    resolvePage({ items: [message({ id: "m1" })], hasMore: false, cursor: null });
    await loading;

    expect(useChatStore.getState().messages).toEqual([]);
  });
});

describe("search", () => {
  const page = (...items: Message[]) => ({ items, hasMore: false, cursor: null });
  beforeEach(() => {
    useChatStore.setState({ activeServerId: "s1" });
  });

  it("searches the open server by text and filters, needs one of them, and clears", async () => {
    mockedApi.searchServerMessages.mockResolvedValue(page(message({ id: "m1" })));

    await useChatStore.getState().searchMessages("  ", {});
    await useChatStore.getState().searchMessages(" hi ", { fromUserId: "u2", fromUsername: "bob", has: "link" });
    await useChatStore.getState().searchMessages("", { before: "2026-01-01" });

    expect(mockedApi.searchServerMessages.mock.calls).toEqual([
      ["s1", { q: "hi", senderId: "u2", has: "link" }],
      ["s1", { before: "2026-01-01" }],
    ]);
    expect(useChatStore.getState().searchResults?.map((m) => m.id)).toEqual(["m1"]);
    useChatStore.getState().clearSearch();
    expect(useChatStore.getState()).toMatchObject({ searchQuery: "", searchFilters: {}, searchResults: null });
  });

  it("finds what someone sent and what mentions them, newest first, once each", async () => {
    mockedApi.searchServerMessages
      .mockResolvedValueOnce(page(message({ id: "a", createdAt: "2026-01-02" }), message({ id: "b", createdAt: "2026-01-01" })))
      .mockResolvedValueOnce(page(message({ id: "c", createdAt: "2026-01-03" }), message({ id: "a", createdAt: "2026-01-02" })));

    await useChatStore.getState().searchUserActivity("u2", "bob");

    expect(mockedApi.searchServerMessages.mock.calls).toEqual([["s1", { senderId: "u2" }], ["s1", { q: "bob" }]]);
    expect(useChatStore.getState().searchResults?.map((m) => m.id)).toEqual(["c", "a", "b"]);
    // The name was searched for as text too: results mark it.
    expect(useChatStore.getState().searchQuery).toBe("bob");
  });
});

describe("server view", () => {
  it("leaveServerView snapshots the view and selectServer restores it", async () => {
    mockedApi.getChannels.mockReturnValue(new Promise(() => {}));
    mockedApi.getServerMembers.mockReturnValue(new Promise(() => {}));
    mockedApi.getCustomEmojis.mockReturnValue(new Promise(() => {}));
    const channels = [channel({ id: "ch1" })];
    useChatStore.setState({ activeServerId: "s1", activeChannelId: "ch1", channels, messages: [message({ id: "m1" })], messagesLoad: "done" });

    useChatStore.getState().leaveServerView();
    expect(useChatStore.getState()).toMatchObject({ activeServerId: null, activeChannelId: null, channels: [], messages: [] });
    expect(mockedGateway.send).not.toHaveBeenCalledWith({ type: "leave_channel", channelId: "ch1" });

    useChatStore.getState().selectServer("s1");
    expect(useChatStore.getState()).toMatchObject({ activeServerId: "s1", activeChannelId: "ch1", channels });
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]);
    expect(mockedGateway.send).toHaveBeenCalledWith({ type: "join_channel", channelId: "ch1" });
  });

  it("selectServer asks for the first channel's messages once, before the channel list renders", async () => {
    mockedApi.getChannels.mockResolvedValue([channel({ id: "t1" }), channel({ id: "t2" })]);
    mockedApi.getServerMembers.mockResolvedValue([]);
    mockedApi.getCustomEmojis.mockResolvedValue([]);
    let channelsShownWhenAsked: number | null = null;
    mockedApi.getMessages.mockImplementation(async () => {
      channelsShownWhenAsked ??= useChatStore.getState().channels.length;
      return { items: [], hasMore: false, cursor: null };
    });
    useChatStore.setState({ activeServerId: null, activeChannelId: null, channels: [] });

    await useChatStore.getState().selectServer("s1");

    expect(mockedApi.getMessages).toHaveBeenCalledTimes(1);
    expect(mockedApi.getMessages).toHaveBeenCalledWith("t1");
    expect(channelsShownWhenAsked).toBe(0);
    expect(useChatStore.getState().activeChannelId).toBe("t1");
  });

  it("loadServers takes the list asked for at startup with the same token", async () => {
    mockedApi.getStoredToken.mockReturnValue("token-a");
    mockedApi.getServers.mockResolvedValueOnce([{ id: "s1", name: "Flux", ownerId: "u1", createdAt: "", role: "owner" }]);
    prefetchServers();
    expect(mockedApi.getServers).toHaveBeenCalledTimes(1);

    await useChatStore.getState().loadServers();
    expect(mockedApi.getServers).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().servers.map((s) => s.id)).toEqual(["s1"]);

    // Taken once: the next load asks again.
    mockedApi.getServers.mockResolvedValueOnce([]);
    await useChatStore.getState().loadServers();
    expect(mockedApi.getServers).toHaveBeenCalledTimes(2);
    mockedApi.getStoredToken.mockReturnValue(null);
  });

  it("loadServers asks again when the token changed since startup", async () => {
    mockedApi.getStoredToken.mockReturnValue("token-a");
    mockedApi.getServers.mockResolvedValueOnce([{ id: "old", name: "Flux", ownerId: "u1", createdAt: "", role: "member" }]);
    prefetchServers();
    mockedApi.getStoredToken.mockReturnValue("token-b");
    mockedApi.getServers.mockResolvedValueOnce([{ id: "s1", name: "Flux", ownerId: "u1", createdAt: "", role: "owner" }]);

    await useChatStore.getState().loadServers();
    expect(useChatStore.getState().servers.map((s) => s.id)).toEqual(["s1"]);
    mockedApi.getStoredToken.mockReturnValue(null);
  });

  it("selectServer joins every text channel and opens the first one", async () => {
    mockedApi.getChannels.mockResolvedValue([channel({ id: "cat", type: "category" }), channel({ id: "t1" }), channel({ id: "t2" })]);
    mockedApi.getServerMembers.mockResolvedValue([]);
    mockedApi.getCustomEmojis.mockResolvedValue([]);
    mockedApi.getMessages.mockResolvedValue({ items: [], hasMore: false, cursor: null });

    await useChatStore.getState().selectServer("s1");

    const joined = mockedGateway.send.mock.calls.map(([event]) => event).filter((e) => e.type === "join_channel");
    expect(joined).toContainEqual({ type: "join_channel", channelId: "t1" });
    expect(joined).toContainEqual({ type: "join_channel", channelId: "t2" });
    expect(useChatStore.getState().activeChannelId).toBe("t1");
  });
});

describe("message events", () => {
  beforeEach(() => {
    useChatStore.setState({
      activeServerId: "s1",
      activeChannelId: "ch1",
      channels: [channel({ id: "ch1" }), channel({ id: "ch2", parentId: "cat" })],
    });
  });

  it("appends messages for the open channel, with the attachments sent alongside", () => {
    const attachment = { id: "a1", filename: "f.png", contentType: "image/png", size: 1 };
    dispatch({ type: "message", message: message({ id: "m1" }), attachments: [attachment] });

    expect(useChatStore.getState().messages.map((m) => [m.id, m.attachments])).toEqual([["m1", [attachment]]]);
  });

  it("marks other channels unread, counts mentions, and adds to what they show when opened", () => {
    channelSnapshots.set("ch2", { messages: [], reactions: {}, hasMoreMessages: false, messageCursor: null });

    dispatch({ type: "message", message: message({ id: "m1", channelId: "ch2", content: "hey @alice" }) });

    expect(useChatStore.getState().unreadChannels.has("ch2")).toBe(true);
    expect(useChatStore.getState().mentionCounts).toEqual({ ch2: 1 });
    expect(channelSnapshots.get("ch2")?.messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("respects category mutes and mention mutes", () => {
    useNotifStore.setState({ mutedCategories: { cat: -1 }, mutedMentionCategories: { cat: true } });

    dispatch({ type: "message", message: message({ id: "m1", channelId: "ch2", content: "@everyone" }) });

    expect(useChatStore.getState().unreadChannels.size).toBe(0);
    expect(useChatStore.getState().mentionCounts).toEqual({});
  });

  it("ignores our own messages in other channels", () => {
    dispatch({ type: "message", message: message({ id: "m1", channelId: "ch2", senderId: "u1" }) });

    expect(useChatStore.getState().unreadChannels.size).toBe(0);
  });

  it("applies edits to the open channel, search results and snapshots", () => {
    channelSnapshots.set("ch2", { messages: [message({ id: "m9", channelId: "ch2" })], reactions: {}, hasMoreMessages: false, messageCursor: null });
    useChatStore.setState({ messages: [message({ id: "m1" })], searchResults: [message({ id: "m1" })] });

    dispatch({ type: "message_edit", messageId: "m1", content: "new", editedAt: "later" });
    dispatch({ type: "message_edit", messageId: "m9", content: "snap", editedAt: "later" });

    expect(useChatStore.getState().messages[0]).toMatchObject({ content: "new", editedAt: "later" });
    expect(useChatStore.getState().searchResults?.[0]).toMatchObject({ content: "new" });
    expect(channelSnapshots.get("ch2")?.messages[0]).toMatchObject({ content: "snap", editedAt: "later" });
  });

  it("puts embeds on their message when they arrive, and drops them when it's edited", () => {
    const embed = { url: "https://a.example", kind: "link" as const, title: "A" };
    channelSnapshots.set("ch2", { messages: [message({ id: "m9", channelId: "ch2" })], reactions: {}, hasMoreMessages: false, messageCursor: null });
    useChatStore.setState({ messages: [message({ id: "m1" })], searchResults: [message({ id: "m1" })] });

    dispatch({ type: "message_embeds", messageId: "m1", channelId: "ch1", embeds: [embed] });
    dispatch({ type: "message_embeds", messageId: "m9", channelId: "ch2", embeds: [embed] });
    expect(useChatStore.getState().messages[0].embeds).toEqual([embed]);
    expect(useChatStore.getState().searchResults?.[0].embeds).toEqual([embed]);
    expect(channelSnapshots.get("ch2")?.messages[0].embeds).toEqual([embed]);

    dispatch({ type: "message_edit", messageId: "m1", content: "new", editedAt: "later" });
    expect(useChatStore.getState().messages[0].embeds).toBeUndefined();

    dispatch({ type: "message_embeds", messageId: "m1", channelId: "ch1", embeds: [], suppressEmbeds: true });
    expect(useChatStore.getState().messages[0]).toMatchObject({ embeds: [], suppressEmbeds: true });
    // Removed stays removed, whatever arrives later.
    dispatch({ type: "message_embeds", messageId: "m1", channelId: "ch1", embeds: [embed] });
    expect(useChatStore.getState().messages[0].suppressEmbeds).toBe(true);
  });

  it("removes deleted messages everywhere", () => {
    channelSnapshots.set("ch2", { messages: [message({ id: "m9", channelId: "ch2" })], reactions: {}, hasMoreMessages: false, messageCursor: null });
    useChatStore.setState({ messages: [message({ id: "m1" }), message({ id: "m2" })] });

    dispatch({ type: "message_delete", messageId: "m1", channelId: "ch1" });
    dispatch({ type: "message_delete", messageId: "m9", channelId: "ch2" });

    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m2"]);
    expect(channelSnapshots.get("ch2")?.messages).toEqual([]);
  });

  it("tracks reactions", () => {
    dispatch({ type: "reaction_add", messageId: "m1", userId: "u2", emoji: "👍" });
    dispatch({ type: "reaction_add", messageId: "m1", userId: "u3", emoji: "👍" });
    dispatch({ type: "reaction_add", messageId: "m1", userId: "u3", emoji: "👍" });
    expect(useChatStore.getState().reactions.m1).toEqual([{ emoji: "👍", userIds: ["u2", "u3"] }]);

    dispatch({ type: "reaction_remove", messageId: "m1", userId: "u2", emoji: "👍" });
    dispatch({ type: "reaction_remove", messageId: "m1", userId: "u3", emoji: "👍" });
    expect(useChatStore.getState().reactions.m1).toEqual([]);
  });

  it("tracks who is typing", () => {
    dispatch({ type: "typing", channelId: "ch1", userId: "u2", active: true });
    expect([...useChatStore.getState().typingUsers.ch1]).toEqual(["u2"]);

    dispatch({ type: "typing", channelId: "ch1", userId: "u2", active: false });
    expect(useChatStore.getState().typingUsers.ch1.size).toBe(0);
  });
});

describe("presence and member events", () => {
  it("tracks presence, keeping onlineUsers in sync with userStatuses", () => {
    dispatch({ type: "presence", userId: "u2", status: "idle" });
    expect(useChatStore.getState().userStatuses).toEqual({ u2: "idle" });
    expect(useChatStore.getState().onlineUsers.has("u2")).toBe(true);

    dispatch({ type: "presence", userId: "u2", status: "offline" });
    expect(useChatStore.getState().userStatuses).toEqual({});
    expect(useChatStore.getState().onlineUsers.has("u2")).toBe(false);
  });

  it("ignores the server's offline echo of our own invisible status", () => {
    useChatStore.setState({ onlineUsers: new Set(["u1"]), userStatuses: { u1: "invisible" } });

    dispatch({ type: "presence", userId: "u1", status: "offline" });

    expect(useChatStore.getState().userStatuses).toEqual({ u1: "invisible" });
  });

  it("applies only the profile fields the server sent", () => {
    useChatStore.setState({
      members: [{
        userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "bob", image: "a.png",
        bannerCss: "header.png",
      }],
    });

    dispatch({ type: "profile_update", userId: "u2", username: "bobby", image: null });

    expect(useChatStore.getState().members[0]).toMatchObject({ username: "bobby", image: null, bannerCss: "header.png" });
  });

  it("renames you in your own profile at once, without a reload", () => {
    dispatch({ type: "profile_update", userId: "u1", username: "Alice" });

    expect(useAuthStore.getState().user).toMatchObject({ id: "u1", username: "Alice", email: "a@test.com" });
  });

  it("renames the other person in direct messages at once", () => {
    useDMStore.setState({
      dmChannels: [
        { id: "d1", otherUser: { id: "u2", username: "bob", image: "a.png" }, createdAt: "" },
        { id: "d2", otherUser: { id: "u3", username: "carol", image: null }, createdAt: "" },
      ] as never,
    });

    dispatch({ type: "profile_update", userId: "u2", username: "bobby" });

    const [bob, carol] = useDMStore.getState().dmChannels;
    expect(bob.otherUser).toEqual({ id: "u2", username: "bobby", image: "a.png" });
    expect(carol.otherUser.username).toBe("carol");
  });

  it("gives someone their new nickname at once, in the open server and one kept for later", () => {
    const bob = { userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "bob", image: null, bannerCss: null } as const;
    const carol = { ...bob, userId: "u3", username: "carol" };
    useChatStore.setState({ members: [bob, carol] });
    serverSnapshots.set("s1", { channels: [], members: [bob], activeChannelId: null });

    dispatch({ type: "member_nickname_updated", serverId: "s1", userId: "u2", nickname: "Bobby Tables" });
    expect(useChatStore.getState().members).toEqual([{ ...bob, nickname: "Bobby Tables" }, carol]);
    expect(serverSnapshots.get("s1")!.members).toEqual([{ ...bob, nickname: "Bobby Tables" }]);

    // Cleared: back to the username. Another server's change leaves this one's members be.
    const before = useChatStore.getState().members;
    dispatch({ type: "member_nickname_updated", serverId: "s2", userId: "u2", nickname: "Elsewhere" });
    expect(useChatStore.getState().members).toBe(before);
    dispatch({ type: "member_nickname_updated", serverId: "s1", userId: "u2", nickname: null });
    expect(useChatStore.getState().members[0].nickname).toBeNull();
    serverSnapshots.delete("s1");
  });

  it("names a message's sender in its notification by their nickname", async () => {
    const notifications = await import("@/lib/notifications.js");
    vi.mocked(notifications.shouldNotifyChannel).mockReturnValueOnce(true);
    useChatStore.setState({
      activeChannelId: "elsewhere",
      channels: [channel({ id: "c1" })],
      members: [{ userId: "u2", serverId: "s1", role: "member", joinedAt: "", username: "bob", image: null, bannerCss: null, nickname: "Bobby" }],
    });

    dispatch({ type: "message", message: { id: "m1", channelId: "c1", senderId: "u2", content: "hi", createdAt: "2026-12-09T10:00:00Z" } as Message });

    expect(notifications.showDesktopNotification).toHaveBeenCalledWith("Bobby", "hi");
  });

  it("keeps who sent a room invite, so the toast can call them by their nickname", () => {
    dispatch({ type: "room_invite", channelId: "r1", channelName: "Room 1", inviterId: "u2", inviterUsername: "bob", serverId: "s1" });
    expect(useChatStore.getState().roomInvites).toMatchObject([{ channelId: "r1", inviterId: "u2", inviterUsername: "bob" }]);
    useChatStore.setState({ roomInvites: [] });
  });

  it("updates our role on the server list when we are promoted", () => {
    useChatStore.setState({ servers: [{ id: "s1", name: "S", ownerId: "u9", createdAt: "", role: "member" }] });

    dispatch({ type: "member_role_updated", serverId: "s1", userId: "u1", role: "admin" });

    expect(useChatStore.getState().servers[0].role).toBe("admin");
  });

  it("adds members who join the open server once, and removes those who leave", () => {
    useChatStore.setState({ activeServerId: "s1" });
    const joined = { type: "member_joined", serverId: "s1", userId: "u2", username: "bob", image: null, role: "member" } as const;

    dispatch(joined);
    dispatch(joined);
    dispatch({ ...joined, serverId: "s2", userId: "u3" });
    expect(useChatStore.getState().members).toMatchObject([{ userId: "u2", serverId: "s1", username: "bob", image: null, role: "member", bannerCss: null }]);

    dispatch({ type: "member_left", serverId: "s1", userId: "u2" });
    expect(useChatStore.getState().members).toEqual([]);
  });

  it("drops a server you were removed from, ends its call and opens your direct messages", async () => {
    const room = channel({ id: "room1", type: "voice", isRoom: true });
    useChatStore.setState({
      servers: [{ id: "s1", name: "S", ownerId: "u9", createdAt: "", role: "member" }],
      activeServerId: "s1", activeChannelId: "ch1", channels: [channel({ id: "ch1" }), room],
      members: [{ userId: "u1", serverId: "s1", role: "member", joinedAt: "", username: "alice", image: null, bannerCss: null }],
      messages: [message({ id: "m1" })],
    });
    channelSnapshots.set("ch1", { messages: [message({ id: "m1" })], reactions: {}, hasMoreMessages: false, messageCursor: null });
    useDMStore.setState({ showingDMs: false });
    voice.connectedChannelId = "room1";

    dispatch({ type: "member_left", serverId: "s1", userId: "u1" });
    await vi.dynamicImportSettled();

    expect(useChatStore.getState()).toMatchObject({ servers: [], activeServerId: null, activeChannelId: null, channels: [], messages: [], members: [] });
    expect(channelSnapshots.has("ch1")).toBe(false);
    expect(voice.leaveVoiceChannel).toHaveBeenCalledOnce();
    expect(useDMStore.getState().showingDMs).toBe(true);
  });
});

describe("room events", () => {
  beforeEach(() => {
    useChatStore.setState({ activeServerId: "s1", activeChannelId: "ch-text" });
  });

  it("room_created adds the room once, and only for the active server", () => {
    const room = channel({ id: "room1", type: "voice", isRoom: true, name: "Chill Room" });

    dispatch({ type: "room_created", channel: room });
    dispatch({ type: "room_created", channel: room });
    dispatch({ type: "room_created", channel: { ...room, id: "room2", serverId: "other-server" } });

    expect(useChatStore.getState().channels.map((c) => c.id)).toEqual(["room1"]);
  });

  it("room_deleted removes the room and leaves voice if we were in it", async () => {
    voice.connectedChannelId = "room1";
    useChatStore.setState({ channels: [channel({ id: "ch-text" }), channel({ id: "room1", type: "voice", isRoom: true })] });

    dispatch({ type: "room_deleted", channelId: "room1", serverId: "s1" });

    expect(useChatStore.getState().channels.map((c) => c.id)).toEqual(["ch-text"]);
    await vi.waitFor(() => expect(voice.leaveVoiceChannel).toHaveBeenCalled());
  });

  it("room_deleted moves us to a text channel and loads it if the room was open", async () => {
    mockedApi.getMessages.mockResolvedValue({ items: [message({ id: "m1", channelId: "ch-text" })], hasMore: false, cursor: null });
    mockedApi.getReactions.mockResolvedValue([]);
    useChatStore.setState({
      activeChannelId: "room1",
      channels: [channel({ id: "ch-text" }), channel({ id: "room1", type: "voice", isRoom: true })],
      messages: [message({ id: "old", channelId: "room1" })],
    });

    dispatch({ type: "room_deleted", channelId: "room1", serverId: "s1" });

    expect(useChatStore.getState().activeChannelId).toBe("ch-text");
    await vi.waitFor(() => expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(["m1"]));
  });

  it("room_lock_toggled updates isLocked", () => {
    useChatStore.setState({ channels: [channel({ id: "room1", type: "voice", isRoom: true })] });

    dispatch({ type: "room_lock_toggled", channelId: "room1", serverId: "s1", isLocked: true });

    expect(useChatStore.getState().channels[0].isLocked).toBe(true);
  });

  it("knocks and invites are queued, dismissable, and expire", () => {
    vi.useFakeTimers();
    try {
      dispatch({ type: "room_knock", channelId: "room1", userId: "knocker1", username: "knocker" });
      dispatch({ type: "room_invite", channelId: "room1", channelName: "Fun Room", inviterUsername: "bob", serverId: "s1" });

      const { roomKnocks, roomInvites } = useChatStore.getState();
      expect(roomKnocks).toMatchObject([{ channelId: "room1", userId: "knocker1", username: "knocker" }]);
      expect(roomInvites).toMatchObject([{ channelId: "room1", channelName: "Fun Room", inviterUsername: "bob" }]);

      useChatStore.getState().dismissKnock(roomKnocks[0].timestamp);
      expect(useChatStore.getState().roomKnocks).toEqual([]);

      vi.advanceTimersByTime(15_000);
      expect(useChatStore.getState().roomInvites).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("room_force_move and room_knock_accepted join the target room", async () => {
    dispatch({ type: "room_force_move", targetChannelId: "room2", targetChannelName: "Room 2" });
    dispatch({ type: "room_knock_accepted", channelId: "room3" });

    await vi.waitFor(() => {
      expect(voice.joinVoiceChannel).toHaveBeenCalledWith("room2");
      expect(voice.joinVoiceChannel).toHaveBeenCalledWith("room3");
    });
  });
});
