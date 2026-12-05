import { describe, it, expect, vi, beforeEach } from "vitest";

const { chatState } = vi.hoisted(() => ({ chatState: { userStatuses: {} as Record<string, string> } }));

vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => ({ user: { id: "u1" } }) } }));
vi.mock("@/stores/chat/store.js", () => ({ useChatStore: { getState: () => chatState } }));

// The Web Audio stand-in from src/test/setup.ts, counting the chimes.
const chimes = vi.fn();
vi.stubGlobal("AudioContext", class extends AudioContext {
  constructor() {
    super();
    chimes();
  }
});

const plugin = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-notification", () => plugin);

import {
  playMessageSound,
  showDesktopNotification,
  requestNotificationPermission,
  shouldNotifyChannel,
} from "@/lib/notifications.js";
import { useNotifStore } from "@/stores/notifications.js";

describe("notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    chatState.userStatuses = {};
  });

  it("chimes, unless sound is turned off or you are on do not disturb", () => {
    playMessageSound();
    expect(chimes).toHaveBeenCalledTimes(1);

    localStorage.setItem("flux-sound-enabled", "false");
    playMessageSound();
    localStorage.clear();
    chatState.userStatuses = { u1: "dnd" };
    playMessageSound();
    expect(chimes).toHaveBeenCalledTimes(1);
  });

  it("shows a notification cut to 100 characters, unless turned off or on do not disturb", async () => {
    showDesktopNotification("Bob", "A".repeat(150));
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledWith({ title: "Bob", body: "A".repeat(100) + "..." }));

    localStorage.setItem("flux-notifications-enabled", "false");
    showDesktopNotification("Alice", "Hello!");
    localStorage.clear();
    chatState.userStatuses = { u1: "dnd" };
    showDesktopNotification("Alice", "Hello!");
    await vi.dynamicImportSettled();
    expect(plugin.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("requestNotificationPermission asks when permission is undecided", async () => {
    plugin.isPermissionGranted.mockResolvedValueOnce(false);
    requestNotificationPermission();
    await vi.waitFor(() => expect(plugin.requestPermission).toHaveBeenCalled());
  });

  describe("shouldNotifyChannel", () => {
    beforeEach(() => {
      useNotifStore.setState({
        channelSettings: {},
        categorySettings: {},
        mutedChannels: {},
        mutedCategories: {},
        defaultChannelSetting: "only_mentions",
      });
    });

    it("notifies only for mentions by default", () => {
      expect(shouldNotifyChannel("ch1", "hello", null, "alice")).toBe(false);
      expect(shouldNotifyChannel("ch1", "hi @alice!", null, "alice")).toBe(true);
      expect(shouldNotifyChannel("ch1", "@everyone look", null, "alice")).toBe(true);
      expect(shouldNotifyChannel("ch1", "@here look", null, "alice")).toBe(true);
      expect(shouldNotifyChannel("ch1", "email bob@alice.com", null, "alice")).toBe(false);
    });

    it("follows channel and category settings", () => {
      useNotifStore.setState({ channelSettings: { ch1: "all" }, categorySettings: { cat: "none" } });

      expect(shouldNotifyChannel("ch1", "hello", "cat", "alice")).toBe(true);
      expect(shouldNotifyChannel("ch2", "@alice", "cat", "alice")).toBe(false);
    });

    it("never notifies for muted channels or categories, or while DND", () => {
      useNotifStore.setState({ mutedChannels: { ch2: -1 }, mutedCategories: { cat: -1 } });

      expect(shouldNotifyChannel("ch2", "@alice", null, "alice")).toBe(false);
      expect(shouldNotifyChannel("ch1", "@alice", "cat", "alice")).toBe(false);

      chatState.userStatuses = { u1: "dnd" };
      expect(shouldNotifyChannel("ch1", "@alice", null, "alice")).toBe(false);
    });
  });
});
