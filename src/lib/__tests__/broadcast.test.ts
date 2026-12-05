import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { VoiceStateMessage } from "@/lib/broadcast.js";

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

const tauri = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (event: { payload: unknown }) => void>(),
    unlisten: vi.fn(),
    emit: vi.fn(() => Promise.resolve()),
    /** Holds `listen` open until released, to simulate a slow registration. */
    gate: Promise.resolve() as Promise<void>,
    listen: vi.fn(),
  };
  state.listen.mockImplementation(async (name: string, handler: (event: { payload: unknown }) => void) => {
    await state.gate;
    state.handlers.set(name, handler);
    return state.unlisten;
  });
  return state;
});

vi.mock("@tauri-apps/api/event", () => ({ emit: tauri.emit, listen: tauri.listen }));

const voiceState: VoiceStateMessage = {
  type: "voice-state", connectedChannelId: "ch1", screenSharerParticipantId: null, screenSharerIdentity: null, screenSharerUsername: null,
};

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
    broadcastState(voiceState);

    const [channel] = MockBroadcastChannel.instances;
    expect(channel.name).toBe("flux-state");
    expect(channel.postMessage).toHaveBeenCalledWith(voiceState);
    expect(channel.close).toHaveBeenCalled();
  });

  it("broadcastState tolerates a missing BroadcastChannel", async () => {
    vi.stubGlobal("BroadcastChannel", class {
      constructor() { throw new Error("Not supported"); }
    });
    const { broadcastState } = await loadBroadcast();
    expect(() => broadcastState(voiceState)).not.toThrow();
  });

  it("onStateUpdate delivers messages until cleaned up", async () => {
    const { onStateUpdate } = await loadBroadcast();
    const callback = vi.fn();
    const cleanup = onStateUpdate(callback);

    const [channel] = MockBroadcastChannel.instances;
    expect(channel.name).toBe("flux-state");
    channel.onmessage!({ data: voiceState });
    expect(callback).toHaveBeenCalledWith(voiceState);

    cleanup();
    expect(channel.close).toHaveBeenCalled();
  });

  it("commands travel on their own channel", async () => {
    const { sendCommand, onCommand } = await loadBroadcast();
    const callback = vi.fn();
    onCommand(callback);
    sendCommand({ type: "request-state" });

    const [listener, sender] = MockBroadcastChannel.instances;
    expect(listener.name).toBe("flux-commands");
    expect(sender.name).toBe("flux-commands");
    expect(sender.postMessage).toHaveBeenCalledWith({ type: "request-state" });

    listener.onmessage!({ data: { type: "request-state" } });
    expect(callback).toHaveBeenCalledWith({ type: "request-state" });
  });

  it("never loads the Tauri event API", async () => {
    const { broadcastState, onStateUpdate } = await loadBroadcast();
    onStateUpdate(vi.fn());
    broadcastState(voiceState);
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

    broadcastState(voiceState);
    sendCommand({ type: "request-state" });
    expect(tauri.emit).toHaveBeenCalledWith("flux-state", voiceState);
    expect(tauri.emit).toHaveBeenCalledWith("flux-command", { type: "request-state" });
  });

  it("delivers Tauri events to subscribers", async () => {
    const { onCommand } = await loadBroadcast();
    const callback = vi.fn();
    onCommand(callback);
    await vi.waitFor(() => expect(tauri.handlers.has("flux-command")).toBe(true));

    tauri.handlers.get("flux-command")!({ payload: { type: "request-state" } });
    expect(callback).toHaveBeenCalledWith({ type: "request-state" });
  });

  it("never registers a Tauri listener when cleaned up before the event module loads", async () => {
    const { onStateUpdate } = await loadBroadcast();
    tauri.listen.mockClear();
    const cleanup = onStateUpdate(vi.fn());
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tauri.listen).not.toHaveBeenCalled();
  });

  it("releases a Tauri listener that finishes registering after cleanup", async () => {
    const { onStateUpdate } = await loadBroadcast();
    let release!: () => void;
    tauri.gate = new Promise<void>((resolve) => { release = resolve; });
    const cleanup = onStateUpdate(vi.fn());
    await vi.waitFor(() => expect(tauri.listen).toHaveBeenCalled());
    cleanup();
    release();
    await vi.waitFor(() => expect(tauri.unlisten).toHaveBeenCalled());
    tauri.gate = Promise.resolve();
  });
});

describe("popout detection", () => {
  it("reads the popout type from the query string", async () => {
    const { getPopoutType, isPopout } = await loadBroadcast();
    setSearch("?popout=screenshare");
    expect(getPopoutType()).toBe("screenshare");
    expect(isPopout()).toBe(true);
    setSearch("?popout=chat");
    expect(getPopoutType()).toBeNull();
    setSearch("?popout=other");
    expect(getPopoutType()).toBeNull();
    setSearch("");
    expect(isPopout()).toBe(false);
  });
});
