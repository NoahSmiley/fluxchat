import { describe, it, expect, vi, beforeEach } from "vitest";

const { authState, chatState } = vi.hoisted(() => ({
  authState: { user: { id: "u1" } as { id: string } | null },
  chatState: { userStatuses: {} as Record<string, string> },
}));

vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => authState } }));
vi.mock("@/stores/chat/index.js", () => ({ useChatStore: { getState: () => chatState } }));

const audioContexts: MockAudioContext[] = [];
class MockAudioContext {
  createOscillator = vi.fn(() => ({
    type: "",
    frequency: { value: 0 },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  }));
  createGain = vi.fn(() => ({
    connect: vi.fn(),
    gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
  }));
  destination = {};
  currentTime = 0;
  close = vi.fn();
  constructor() {
    audioContexts.push(this);
  }
}
vi.stubGlobal("AudioContext", MockAudioContext);

const NotificationMock = Object.assign(vi.fn(), {
  permission: "granted" as NotificationPermission,
  requestPermission: vi.fn(),
});
vi.stubGlobal("Notification", NotificationMock);

import {
  playMessageSound,
  showDesktopNotification,
  requestNotificationPermission,
} from "@/lib/notifications.js";

describe("notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    audioContexts.length = 0;
    NotificationMock.permission = "granted";
    authState.user = { id: "u1" };
    chatState.userStatuses = {};
  });

  it("playMessageSound creates AudioContext and oscillators", () => {
    playMessageSound();

    expect(audioContexts).toHaveLength(1);
    expect(audioContexts[0].createOscillator).toHaveBeenCalled();
    expect(audioContexts[0].createGain).toHaveBeenCalled();
  });

  it("playMessageSound skips when sound is disabled", () => {
    localStorage.setItem("flux-sound-enabled", "false");

    playMessageSound();

    expect(audioContexts).toHaveLength(0);
  });

  it("playMessageSound skips when user is DND", () => {
    chatState.userStatuses = { u1: "dnd" };

    playMessageSound();

    expect(audioContexts).toHaveLength(0);
  });

  it("showDesktopNotification creates Notification", () => {
    showDesktopNotification("Alice", "Hello there!");

    expect(NotificationMock).toHaveBeenCalledWith("Alice", {
      body: "Hello there!",
      silent: true,
    });
  });

  it("showDesktopNotification skips when notifications disabled", () => {
    localStorage.setItem("flux-notifications-enabled", "false");

    showDesktopNotification("Alice", "Hello!");

    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("showDesktopNotification skips when user is DND", () => {
    chatState.userStatuses = { u1: "dnd" };

    showDesktopNotification("Alice", "Hello!");

    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("showDesktopNotification truncates text longer than 100 chars", () => {
    showDesktopNotification("Bob", "A".repeat(150));

    expect(NotificationMock).toHaveBeenCalledWith("Bob", {
      body: "A".repeat(100) + "...",
      silent: true,
    });
  });

  it("requestNotificationPermission asks when permission is undecided", () => {
    NotificationMock.permission = "default";

    requestNotificationPermission();

    expect(NotificationMock.requestPermission).toHaveBeenCalled();
  });
});
