import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChatStateMessage } from "@/lib/broadcast.js";

class MockBroadcastChannel {
  static instances: MockBroadcastChannel[] = [];
  name: string;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();
  constructor(name: string) {
    this.name = name;
    MockBroadcastChannel.instances.push(this);
  }
}

const tauri = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  unlisten: vi.fn(),
  emit: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: tauri.emit,
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    tauri.handlers.set(name, handler);
    return tauri.unlisten;
  }),
}));

const chatState: ChatStateMessage = { type: "chat-state", messages: [], activeChannelId: "ch1", channelName: "general" };

function setSearch(search: string) {
  Object.defineProperty(window, "location", {
    value: { search, protocol: "https:", host: "localhost" },
    writable: true,
    configurable: true,
  });
}

/** A fresh module instance, so the Tauri check reruns against the current globals. */
const loadBroadcast = () => import("@/lib/broadcast.js");

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  tauri.handlers.clear();
  MockBroadcastChannel.instances = [];
  vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
  setSearch("");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("broadcast in the browser", () => {
  it("broadcastState posts on the state channel and closes it", async () => {
    const { broadcastState } = await loadBroadcast();
    broadcastState(chatState);

    const [channel] = MockBroadcastChannel.instances;
    expect(channel.name).toBe("flux-state");
    expect(channel.postMessage).toHaveBeenCalledWith(chatState);
    expect(channel.close).toHaveBeenCalled();
  });

  it("broadcastState tolerates a missing BroadcastChannel", async () => {
    vi.stubGlobal("BroadcastChannel", class {
      constructor() { throw new Error("Not supported"); }
    });
    const { broadcastState } = await loadBroadcast();
    expect(() => broadcastState(chatState)).not.toThrow();
  });

  it("onStateUpdate delivers messages until cleaned up", async () => {
    const { onStateUpdate } = await loadBroadcast();
    const callback = vi.fn();
    const cleanup = onStateUpdate(callback);

    const [channel] = MockBroadcastChannel.instances;
    expect(channel.name).toBe("flux-state");
    channel.onmessage!({ data: chatState });
    expect(callback).toHaveBeenCalledWith(chatState);

    cleanup();
    expect(channel.close).toHaveBeenCalled();
  });

  it("commands travel on their own channel", async () => {
    const { sendCommand, onCommand } = await loadBroadcast();
    const callback = vi.fn();
    onCommand(callback);
    sendCommand({ type: "send-message", content: "hello" });

    const [listener, sender] = MockBroadcastChannel.instances;
    expect(listener.name).toBe("flux-commands");
    expect(sender.name).toBe("flux-commands");
    expect(sender.postMessage).toHaveBeenCalledWith({ type: "send-message", content: "hello" });

    listener.onmessage!({ data: { type: "request-state" } });
    expect(callback).toHaveBeenCalledWith({ type: "request-state" });
  });

  it("never loads the Tauri event API", async () => {
    const { broadcastState, onStateUpdate } = await loadBroadcast();
    onStateUpdate(vi.fn());
    broadcastState(chatState);
    await vi.dynamicImportSettled();
    expect(tauri.emit).not.toHaveBeenCalled();
    expect(tauri.handlers.size).toBe(0);
  });
});

describe("broadcast inside Tauri", () => {
  beforeEach(() => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
  });

  it("emits state and commands as Tauri events as well", async () => {
    const { broadcastState, sendCommand } = await loadBroadcast();
    await vi.dynamicImportSettled();

    broadcastState(chatState);
    sendCommand({ type: "stop-watching" });
    expect(tauri.emit).toHaveBeenCalledWith("flux-state", chatState);
    expect(tauri.emit).toHaveBeenCalledWith("flux-command", { type: "stop-watching" });
  });

  it("delivers Tauri events to subscribers", async () => {
    const { onCommand } = await loadBroadcast();
    const callback = vi.fn();
    onCommand(callback);
    await vi.waitFor(() => expect(tauri.handlers.has("flux-command")).toBe(true));

    tauri.handlers.get("flux-command")!({ payload: { type: "request-state" } });
    expect(callback).toHaveBeenCalledWith({ type: "request-state" });
  });

  it("drops a Tauri listener that finishes subscribing after cleanup", async () => {
    const { onStateUpdate } = await loadBroadcast();
    const cleanup = onStateUpdate(vi.fn());
    cleanup();
    await vi.waitFor(() => expect(tauri.unlisten).toHaveBeenCalled());
  });
});

describe("popout detection", () => {
  it("reads the popout type from the query string", async () => {
    const { getPopoutType, isPopout } = await loadBroadcast();
    setSearch("?popout=chat");
    expect(getPopoutType()).toBe("chat");
    setSearch("?popout=screenshare");
    expect(isPopout()).toBe(true);
    setSearch("?popout=other");
    expect(getPopoutType()).toBeNull();
    setSearch("");
    expect(isPopout()).toBe(false);
  });
});
