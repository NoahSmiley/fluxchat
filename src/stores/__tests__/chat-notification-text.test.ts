import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, WSServerEvent } from "@/types/shared.js";

// Messages from someone else, arriving while you look elsewhere: their desktop notifications.
const { gatewayHandlers } = vi.hoisted(() => ({ gatewayHandlers: [] as ((event: WSServerEvent) => void)[] }));
vi.mock("../../lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn((handler: (event: WSServerEvent) => void) => gatewayHandlers.push(handler)), onConnect: vi.fn() },
}));
vi.mock("../../lib/notifications.js", () => ({
  playMessageSound: vi.fn(),
  showDesktopNotification: vi.fn(),
  shouldNotifyChannel: vi.fn(() => true),
}));
// A DM as its keys open it.
vi.mock("@/stores/dm/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/dm/store.js")>()),
  decryptDM: vi.fn(async () => "## Plan\n**8 PM** in Room 1, and the ending: ||the ship sinks||"),
}));

import { showDesktopNotification } from "@/lib/notifications.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";

const dispatch = (event: WSServerEvent) => {
  for (const handler of gatewayHandlers) handler(event);
};
const message = (content: string): Message => ({ id: "m1", channelId: "ch2", senderId: "u2", content, createdAt: "2026-12-07T10:00:00Z" });

beforeEach(() => {
  vi.mocked(showDesktopNotification).mockClear();
  useAuthStore.setState({ user: { id: "u1", email: "noah@test.com", username: "noah" } });
  useChatStore.setState({
    activeChannelId: "ch1",
    members: [{ userId: "u2", serverId: "s1", username: "tim", image: null, role: "member", joinedAt: "2026-01-01", bannerCss: null }],
  });
});

describe("notifications show plain text: no marks, and a spoiler as a word, never what it hides", () => {
  it("for channel messages", () => {
    dispatch({ type: "message", message: message("# Finale\n**the killer** is ||Bob||, see [the clip](https://a.example/x)") });
    expect(showDesktopNotification).toHaveBeenCalledWith("tim", "Finale\nthe killer is Spoiler, see the clip");
  });

  it("for direct messages", async () => {
    useDMStore.setState({ dmChannels: [{ id: "dm1", otherUser: { id: "u2", username: "tim", image: null }, createdAt: "2026-01-01" }], activeDMChannelId: null });
    dispatch({ type: "dm_message", message: { id: "d1", dmChannelId: "dm1", senderId: "u2", ciphertext: "sealed", mlsEpoch: 1, createdAt: "2026-12-07T10:00:00Z" } });
    await vi.waitFor(() => expect(showDesktopNotification).toHaveBeenCalledWith("tim", "Plan\n8 PM in Room 1, and the ending: Spoiler"));
  });
});
