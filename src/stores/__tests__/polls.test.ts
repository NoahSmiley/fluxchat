import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, Poll, WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getPoll: vi.fn(),
  getStoredToken: vi.fn(() => null),
  getSession: vi.fn(() => Promise.resolve(null)),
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
  shouldNotifyChannel: vi.fn(() => true),
}));

vi.mock("../crypto.js", () => ({
  useCryptoStore: { getState: vi.fn(() => ({ initialize: vi.fn(() => Promise.resolve()) })), subscribe: vi.fn() },
}));

import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { showDesktopNotification } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { channelSnapshots } from "@/stores/chat/store.js";
import { endPoll, postPoll, refreshPoll, votePoll } from "@/stores/chat/polls.js";

const dispatch = (event: WSServerEvent) => gatewayHandlers.forEach((handler) => handler(event));

const POLL: Poll = {
  question: "Movie night?",
  answers: ["Friday", "Saturday"],
  multi: false,
  endsAt: "2026-12-08T12:00:00Z",
  ended: false,
  voterCount: 0,
};

function pollMessage(overrides: Partial<Poll> = {}, id = "p1"): Message {
  return { id, channelId: "ch1", senderId: "noah", content: "Movie night?", createdAt: "2026-12-07T12:00:00Z", poll: { ...POLL, ...overrides } };
}

const INITIAL = useChatStore.getState();
const pollOf = (id = "p1") => useChatStore.getState().messages.find((m) => m.id === id)?.poll;

beforeEach(() => {
  vi.clearAllMocks();
  channelSnapshots.clear();
  useChatStore.setState({ ...INITIAL, activeChannelId: "ch1", messages: [pollMessage()] });
  useAuthStore.setState({ user: { id: "tim", email: "tim@x", username: "tim" } });
});

describe("poll events", () => {
  it("poll_results give a voter each answer's votes and the new total", () => {
    dispatch({ type: "poll_results", messageId: "p1", channelId: "ch1", voterCount: 2, ended: false,
      results: [{ count: 1, voterIds: ["tim"] }, { count: 1, voterIds: ["maya"] }] });
    expect(pollOf()).toMatchObject({ voterCount: 2, ended: false, results: [{ count: 1, voterIds: ["tim"] }, { count: 1, voterIds: ["maya"] }] });
  });

  it("poll_update changes only how many have voted, keeping a voter's results", () => {
    dispatch({ type: "poll_update", messageId: "p1", channelId: "ch1", voterCount: 3 });
    expect(pollOf()).toEqual({ ...POLL, voterCount: 3 });

    dispatch({ type: "poll_results", messageId: "p1", channelId: "ch1", voterCount: 3, ended: false,
      results: [{ count: 2, voterIds: ["tim", "maya"] }, { count: 1, voterIds: ["sam"] }] });
    dispatch({ type: "poll_update", messageId: "p1", channelId: "ch1", voterCount: 3 });
    expect(pollOf()?.results).toHaveLength(2);
  });

  it("takes the results away when your vote was taken back, until the end", () => {
    dispatch({ type: "poll_results", messageId: "p1", channelId: "ch1", voterCount: 1, ended: false, results: [{ count: 1, voterIds: ["tim"] }, { count: 0, voterIds: [] }] });
    dispatch({ type: "poll_update", messageId: "p1", channelId: "ch1", voterCount: 0, voted: false });
    expect(pollOf()).toEqual({ ...POLL, voterCount: 0 });

    // Ended: everyone sees them, whatever comes after.
    dispatch({ type: "poll_results", messageId: "p1", channelId: "ch1", voterCount: 1, ended: true, results: [{ count: 1, voterIds: ["maya"] }, { count: 0, voterIds: [] }] });
    dispatch({ type: "poll_update", messageId: "p1", channelId: "ch1", voterCount: 1, voted: false });
    expect(pollOf()).toMatchObject({ ended: true, voterCount: 1, results: [{ count: 1 }, { count: 0 }] });
  });

  it("reach the poll in search results and in other channels' snapshots", () => {
    useChatStore.setState({ messages: [], searchResults: [pollMessage()] });
    channelSnapshots.set("ch2", { messages: [pollMessage({}, "p2")], reactions: {}, hasMoreMessages: false, messageCursor: null });

    dispatch({ type: "poll_update", messageId: "p1", channelId: "ch1", voterCount: 4 });
    dispatch({ type: "poll_results", messageId: "p2", channelId: "ch2", voterCount: 2, ended: true, results: [{ count: 2, voterIds: ["a", "b"] }, { count: 0, voterIds: [] }] });
    expect(useChatStore.getState().searchResults?.[0].poll?.voterCount).toBe(4);
    expect(channelSnapshots.get("ch2")?.messages[0].poll).toMatchObject({ ended: true, voterCount: 2 });
  });

  it("leave everything else as it was", () => {
    const before = useChatStore.getState();
    dispatch({ type: "poll_update", messageId: "gone", channelId: "ch1", voterCount: 1 });
    expect(useChatStore.getState()).toBe(before);
  });

  it("a new poll notifies as Poll: and its question", () => {
    useChatStore.setState({ activeChannelId: "elsewhere", channels: [] });
    dispatch({ type: "message", message: pollMessage() });
    expect(showDesktopNotification).toHaveBeenCalledWith("Someone", "Poll: Movie night?");
  });
});

describe("poll actions", () => {
  it("post a poll as a message whose text is its question, vote, and end one", () => {
    const poll = { question: "Movie night?", answers: ["Friday", "Saturday"], multi: true, durationHours: 4 };
    expect(postPoll("ch1", poll)).toBe(true);
    expect(gateway.send).toHaveBeenCalledWith({ type: "send_message", channelId: "ch1", content: "Movie night?", poll });
    votePoll("p1", [0, 1]);
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_vote", messageId: "p1", answers: [0, 1] });
    votePoll("p1", []);
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_vote", messageId: "p1", answers: [] });
    endPoll("p1");
    expect(gateway.send).toHaveBeenCalledWith({ type: "poll_end", messageId: "p1" });
  });

  it("asks the server for a poll whose time is up and shows what it says", async () => {
    const ended = { ...POLL, ended: true, voterCount: 1, results: [{ count: 1, voterIds: ["maya"] }, { count: 0, voterIds: [] }] };
    vi.mocked(api.getPoll).mockResolvedValueOnce(ended);
    await refreshPoll("p1");
    expect(api.getPoll).toHaveBeenCalledWith("p1");
    expect(pollOf()).toEqual(ended);
  });
});
