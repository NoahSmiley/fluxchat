import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Channel, Message, MessagesPage, WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getMessages: vi.fn(),
  getReactions: vi.fn(async () => []),
  getMessagesBackTo: vi.fn(),
  getPins: vi.fn(),
  getThread: vi.fn(),
  getStoredToken: vi.fn(() => null),
}));

const { gatewayHandlers } = vi.hoisted(() => ({ gatewayHandlers: [] as ((event: WSServerEvent) => void)[] }));
vi.mock("../../lib/ws.js", () => ({
  gateway: {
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
  useCryptoStore: { getState: vi.fn(() => ({ initialize: vi.fn(() => Promise.resolve()), dmsOpened: vi.fn() })), subscribe: vi.fn() },
}));
vi.mock("../voice/store.js", () => ({ useVoiceStore: { getState: () => ({ connectedChannelId: null }) } }));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { useChatStore } from "@/stores/chat/index.js";
import { channelSnapshots } from "@/stores/chat/store.js";
import { setPinned, showPins, usePinsStore } from "@/stores/chat/pins.js";
import { useChatNotice } from "@/stores/chat/notice.js";
import { openThreadId, useThreadStore } from "@/stores/chat/threads.js";

const mockedApi = vi.mocked(api);

function dispatch(event: WSServerEvent) {
  for (const handler of gatewayHandlers) handler(event);
}

function channel(id: string): Channel {
  return { id, serverId: "s1", name: id, type: "text", bitrate: null, parentId: null, position: 0, isRoom: false, creatorId: null, isLocked: false, createdAt: "" };
}

/** Message `n` of a channel, sent `n` seconds into the day: times sort as the server's do. */
function message(n: number, overrides: Partial<Message> = {}): Message {
  return { id: `m${n}`, channelId: "ch1", senderId: "u2", content: `msg ${n}`, createdAt: at(n), ...overrides };
}
const at = (n: number) => `2026-12-06T10:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000+00:00`;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
const ids = (messages: Message[]) => messages.map((m) => m.id);
const page = (items: Message[], hasMore: boolean, extra: Partial<MessagesPage> = {}): MessagesPage => (
  { items, hasMore, cursor: items[0]?.createdAt ?? null, ...extra }
);

const INITIAL = useChatStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useChatStore.setState(INITIAL, true);
  useChatStore.setState({ activeServerId: "s1", channels: [channel("ch1"), channel("ch2")] });
  usePinsStore.setState({ channelId: null, open: false, pins: null, failed: false });
  useChatNotice.setState({ notice: null });
});

describe("message_pin", () => {
  it("marks the message pinned wherever it is listed, and unpinning clears it", () => {
    useChatStore.setState({ activeChannelId: "ch1", messages: [message(1), message(2)], searchResults: [message(1)] });
    channelSnapshots.set("ch1-old", { messages: [message(1)], reactions: {}, hasMoreMessages: false, messageCursor: null });

    dispatch({ type: "message_pin", messageId: "m1", channelId: "ch1", pinnedAt: at(500), pinnedBy: "u1" });
    const { messages, searchResults } = useChatStore.getState();
    expect(messages[0]).toMatchObject({ pinnedAt: at(500), pinnedBy: "u1" });
    expect(messages[1].pinnedAt).toBeUndefined();
    expect(searchResults![0]).toMatchObject({ pinnedBy: "u1" });
    expect(channelSnapshots.get("ch1-old")!.messages[0]).toMatchObject({ pinnedBy: "u1" });

    dispatch({ type: "message_pin", messageId: "m1", channelId: "ch1", pinnedAt: null, pinnedBy: null });
    expect(useChatStore.getState().messages[0]).toEqual(message(1));
    expect(useChatStore.getState().searchResults![0]).toEqual(message(1));
  });

  it("keeps the open list of pins with the channel: a new pin asks again, unpins, edits and deletions change it in place", async () => {
    const pinned = (n: number) => message(n, { pinnedAt: at(600 + n), pinnedBy: "u1" });
    mockedApi.getPins.mockResolvedValueOnce([pinned(2), pinned(1)]);
    showPins("ch1");
    await vi.waitFor(() => expect(ids(usePinsStore.getState().pins ?? [])).toEqual(["m2", "m1"]));

    mockedApi.getPins.mockResolvedValueOnce([pinned(3), pinned(2), pinned(1)]);
    dispatch({ type: "message_pin", messageId: "m3", channelId: "ch1", pinnedAt: at(603), pinnedBy: "u1" });
    await vi.waitFor(() => expect(ids(usePinsStore.getState().pins ?? [])).toEqual(["m3", "m2", "m1"]));
    expect(mockedApi.getPins).toHaveBeenCalledTimes(2);

    dispatch({ type: "message_pin", messageId: "m2", channelId: "ch1", pinnedAt: null, pinnedBy: null });
    dispatch({ type: "message_edit", messageId: "m3", content: "msg 3, edited", editedAt: at(700) });
    dispatch({ type: "message_delete", messageId: "m1", channelId: "ch1" });
    const pins = usePinsStore.getState().pins!;
    expect(ids(pins)).toEqual(["m3"]);
    expect(pins[0]).toMatchObject({ content: "msg 3, edited", editedAt: at(700) });

    // Closed, a new pin leaves it to be asked for when it opens again.
    showPins(null);
    dispatch({ type: "message_pin", messageId: "m4", channelId: "ch1", pinnedAt: at(604), pinnedBy: "u1" });
    expect(usePinsStore.getState().pins).toBeNull();
    expect(mockedApi.getPins).toHaveBeenCalledTimes(2);
  });

  it("shows the server's refusal of a pin, and no stray error after one that went through", () => {
    setPinned("m1", true);
    expect(gateway.send).toHaveBeenLastCalledWith({ type: "pin_message", messageId: "m1" });
    dispatch({ type: "error", message: "A channel can have 50 pinned messages. Unpin one to pin this." });
    expect(useChatNotice.getState().notice?.text).toBe("A channel can have 50 pinned messages. Unpin one to pin this.");

    useChatNotice.setState({ notice: null });
    setPinned("m2", false);
    expect(gateway.send).toHaveBeenLastCalledWith({ type: "unpin_message", messageId: "m2" });
    dispatch({ type: "message_pin", messageId: "m2", channelId: "ch1", pinnedAt: null, pinnedBy: null });
    dispatch({ type: "error", message: "Failed to save message" });
    expect(useChatNotice.getState().notice).toBeNull();
  });
});

describe("jumpToMessage", () => {
  /** ch1 open with its newest page, m50..m99, and older messages left. */
  function openWithNewestPage() {
    useChatStore.setState({ activeChannelId: "ch1", messagesLoad: "done", messages: range(50, 99), hasMoreMessages: true, messageCursor: at(50) });
  }

  it("loads the history back to an older message in one request, joined on to the list, and asks the list to show it", async () => {
    openWithNewestPage();
    mockedApi.getMessagesBackTo.mockResolvedValueOnce(page(range(5, 49), true, {
      reactions: [{ id: "r", messageId: "m10", userId: "u3", emoji: "👍", createdAt: "" }],
    }));

    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m10", createdAt: at(10) });

    expect(mockedApi.getMessagesBackTo).toHaveBeenCalledTimes(1);
    expect(mockedApi.getMessagesBackTo).toHaveBeenCalledWith("ch1", at(50), at(10));
    const s = useChatStore.getState();
    expect(ids(s.messages)).toEqual(ids(range(5, 99)));
    expect(s).toMatchObject({ hasMoreMessages: true, messageCursor: at(5), loadingMessages: false, jumpTarget: { channelId: "ch1", messageId: "m10" } });
    expect(s.reactions.m10).toEqual([{ emoji: "👍", userIds: ["u3"] }]);
    expect(mockedApi.getMessages).not.toHaveBeenCalled();
  });

  it("asks again while the message lies further back than one answer brings", async () => {
    openWithNewestPage();
    mockedApi.getMessagesBackTo
      .mockResolvedValueOnce(page(range(20, 49), true))
      .mockResolvedValueOnce(page(range(0, 19), false));

    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m3", createdAt: at(3) });

    expect(mockedApi.getMessagesBackTo.mock.calls).toEqual([["ch1", at(50), at(3)], ["ch1", at(20), at(3)]]);
    expect(ids(useChatStore.getState().messages)).toEqual(ids(range(0, 99)));
    expect(useChatStore.getState().jumpTarget).toEqual({ channelId: "ch1", messageId: "m3" });
  });

  it("opens the message's channel first, then loads back from its newest page", async () => {
    useChatStore.setState({ activeChannelId: "ch2", messagesLoad: "done", messages: [message(1, { channelId: "ch2" })] });
    mockedApi.getMessages.mockResolvedValueOnce(page(range(50, 99), true));
    mockedApi.getMessagesBackTo.mockResolvedValueOnce(page(range(10, 49), true));

    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m30", createdAt: at(30) });

    expect(mockedApi.getMessages).toHaveBeenCalledWith("ch1");
    expect(mockedApi.getMessagesBackTo).toHaveBeenCalledWith("ch1", at(50), at(30));
    expect(useChatStore.getState()).toMatchObject({ activeChannelId: "ch1", jumpTarget: { channelId: "ch1", messageId: "m30" } });
    expect(ids(useChatStore.getState().messages)).toEqual(ids(range(10, 99)));
  });

  it("shows a message already loaded without asking for anything, and leaves a search in its channel", async () => {
    openWithNewestPage();
    useChatStore.setState({ searchQuery: "msg", searchResults: [message(60)] });

    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m60", createdAt: at(60) });

    expect(mockedApi.getMessagesBackTo).not.toHaveBeenCalled();
    expect(useChatStore.getState()).toMatchObject({ searchResults: null, searchQuery: "", jumpTarget: { channelId: "ch1", messageId: "m60" } });
  });

  it("ends quietly with a notice when the message no longer exists", async () => {
    openWithNewestPage();
    // Within what is loaded, but not there: deleted.
    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m70-gone", createdAt: at(70) });
    expect(useChatNotice.getState().notice?.text).toBe("That message was deleted.");

    // Further back: loaded back to where it was, and it isn't there either.
    useChatNotice.setState({ notice: null });
    mockedApi.getMessagesBackTo.mockResolvedValueOnce(page(range(0, 49), false));
    await useChatStore.getState().jumpToMessage({ channelId: "ch1", messageId: "m20-gone", createdAt: at(20) });
    expect(mockedApi.getMessagesBackTo).toHaveBeenCalledTimes(1);
    expect(useChatNotice.getState().notice?.text).toBe("That message was deleted.");
    expect(useChatStore.getState().jumpTarget).toBeNull();
  });
});

describe("jumpToMessage into a thread", () => {
  const thread = {
    id: "th1", serverId: "s1", parentChannelId: "ch1", name: "ranked tonight", starterMessageId: "m5", creatorId: "u2",
    createdAt: at(5), lastMessageAt: at(9), messageCount: 3, archived: false, archivedAt: null,
  };

  it("opens a thread's message in its thread beside its channel, and says a gone one is gone", async () => {
    useChatStore.setState({ activeChannelId: "ch1", messagesLoad: "done", messages: range(0, 9) });
    useThreadStore.setState({ threads: { th1: thread }, panel: null });
    mockedApi.getMessages.mockResolvedValue(page([message(7, { channelId: "th1" })], false));
    mockedApi.getThread.mockResolvedValue({ ...thread, starterMessage: null });

    // A forward's line points at the thread (threads aren't in the channel list).
    await useChatStore.getState().jumpToMessage({ channelId: "th1", messageId: "m7", createdAt: at(7) });
    expect(openThreadId(useThreadStore.getState())).toBe("th1");
    expect(useChatStore.getState().activeChannelId).toBe("ch1");
    expect(useChatNotice.getState().notice).toBeNull();

    // A thread the server no longer has: the message is gone.
    useThreadStore.setState({ panel: null });
    mockedApi.getThread.mockRejectedValueOnce(new Error("404"));
    await useChatStore.getState().jumpToMessage({ channelId: "th-gone", messageId: "m1", createdAt: at(1) });
    expect(openThreadId(useThreadStore.getState())).toBeNull();
    expect(useChatNotice.getState().notice?.text).toBe("That message was deleted.");
  });
});
