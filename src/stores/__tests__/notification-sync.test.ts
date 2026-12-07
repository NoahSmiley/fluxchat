import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NotificationSettings, WSServerEvent } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getNotificationSettings: vi.fn(),
  putNotificationSettings: vi.fn(() => Promise.resolve()),
}));

const { gatewayHandlers, connectHandlers, status } = vi.hoisted(() => ({
  gatewayHandlers: new Set<(event: WSServerEvent) => void>(),
  connectHandlers: new Set<() => void>(),
  status: { value: "connecting" },
}));
vi.mock("../../lib/ws.js", () => ({
  gateway: {
    on: vi.fn((handler: (event: WSServerEvent) => void) => {
      gatewayHandlers.add(handler);
      return () => gatewayHandlers.delete(handler);
    }),
    onConnect: vi.fn((handler: () => void) => {
      connectHandlers.add(handler);
      return () => connectHandlers.delete(handler);
    }),
    getStatus: () => status.value,
  },
}));

import * as api from "@/lib/api/index.js";
import { startNotificationSync } from "@/stores/notificationSync.js";
import { useNotifStore } from "@/stores/notifications.js";

const mockedApi = vi.mocked(api);
const store = () => useNotifStore.getState();

const DEFAULTS: NotificationSettings = {
  defaultChannelSetting: "only_mentions",
  channelSettings: {},
  categorySettings: {},
  mutedChannels: {},
  mutedCategories: {},
  mutedMentionChannels: {},
  mutedMentionCategories: {},
};

const ON_THE_PHONE: NotificationSettings = {
  ...DEFAULTS,
  defaultChannelSetting: "all",
  channelSettings: { ch9: "none" },
  mutedChannels: { ch8: -1 },
};

function settings(): NotificationSettings {
  const { defaultChannelSetting, channelSettings, categorySettings, mutedChannels, mutedCategories,
    mutedMentionChannels, mutedMentionCategories } = store();
  return { defaultChannelSetting, channelSettings, categorySettings, mutedChannels, mutedCategories,
    mutedMentionChannels, mutedMentionCategories };
}

/** Signed in, the gateway connects and the server answers with `answer`. */
async function connect(answer: { settings: NotificationSettings; stored: boolean } | Error) {
  if (answer instanceof Error) mockedApi.getNotificationSettings.mockRejectedValue(answer);
  else mockedApi.getNotificationSettings.mockResolvedValue(answer);
  for (const handler of connectHandlers) handler();
  await vi.waitFor(() => expect(mockedApi.getNotificationSettings).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(0);
}

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  status.value = "connecting";
  useNotifStore.setState(DEFAULTS);
  stop = startNotificationSync();
});

afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

describe("notification settings kept on the server", () => {
  it("take the server's copy on connect, without saving it back", async () => {
    store().setChannelSetting("ch1", "all");
    await connect({ settings: ON_THE_PHONE, stored: true });
    expect(settings()).toEqual(ON_THE_PHONE);
    // Kept here too, for when the server can't be reached.
    expect(JSON.parse(localStorage.getItem("flux-notif-prefs")!).state.defaultChannelSetting).toBe("all");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
  });

  it("the first time, a server with none takes this computer's own, once", async () => {
    store().muteChannel("ch1", -1);
    store().setDefaultChannelSetting("all");
    await connect({ settings: DEFAULTS, stored: false });
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledTimes(1);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledWith({
      ...DEFAULTS, defaultChannelSetting: "all", mutedChannels: { ch1: -1 },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledTimes(1);
  });

  it("a computer with only the defaults sends nothing until something changes", async () => {
    await connect({ settings: DEFAULTS, stored: false });
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
    store().setCategorySetting("cat1", "none");
    await vi.advanceTimersByTimeAsync(800);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledWith({ ...DEFAULTS, categorySettings: { cat1: "none" } });
  });

  it("changes are saved a moment after, once for a run of them", async () => {
    await connect({ settings: DEFAULTS, stored: true });
    store().setChannelSetting("ch1", "all");
    await vi.advanceTimersByTimeAsync(500);
    store().setMuteChannelMentions("ch1", true);
    store().muteCategory("cat1", 4_102_444_800_000);
    await vi.advanceTimersByTimeAsync(799);
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledTimes(1);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledWith({
      ...DEFAULTS,
      channelSettings: { ch1: "all" },
      mutedMentionChannels: { ch1: true },
      mutedCategories: { cat1: 4_102_444_800_000 },
    });
    // Changing it back to what the server has needs no save.
    store().setChannelSetting("ch2", "none");
    store().setChannelSetting("ch2", "default");
    useNotifStore.setState({ channelSettings: { ch1: "all" } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockedApi.putNotificationSettings).toHaveBeenCalledTimes(1);
  });

  it("a save on another device is taken here, and not sent back", async () => {
    await connect({ settings: DEFAULTS, stored: true });
    for (const handler of gatewayHandlers) handler({ type: "notification_settings", settings: ON_THE_PHONE });
    expect(settings()).toEqual(ON_THE_PHONE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
  });

  it("with a server that keeps none, the settings stay this computer's", async () => {
    store().setChannelSetting("ch1", "none");
    await connect(new Error("404"));
    expect(settings().channelSettings).toEqual({ ch1: "none" });
    store().setChannelSetting("ch2", "all");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
  });

  it("loads at once when the gateway is already open, and stops with the session", async () => {
    stop?.();
    status.value = "open";
    mockedApi.getNotificationSettings.mockResolvedValue({ settings: ON_THE_PHONE, stored: true });
    stop = startNotificationSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(settings()).toEqual(ON_THE_PHONE);

    stop();
    stop = undefined;
    store().setDefaultChannelSetting("none");
    for (const handler of gatewayHandlers) handler({ type: "notification_settings", settings: DEFAULTS });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settings().defaultChannelSetting).toBe("none");
    expect(mockedApi.putNotificationSettings).not.toHaveBeenCalled();
  });
});
