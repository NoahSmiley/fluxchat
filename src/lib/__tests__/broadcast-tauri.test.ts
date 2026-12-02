import { describe, it, expect, vi } from "vitest";

type Handler = (event: { payload: unknown }) => void;

const tauri = vi.hoisted(() => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  const handlers = new Map<string, Handler>();
  const pending: { resolve: () => void }[] = [];
  const unlisten = vi.fn();
  return {
    handlers,
    pending,
    unlisten,
    emit: vi.fn(async (_event: string, _payload: unknown) => {}),
    listen: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
      return new Promise<() => void>((resolve) => pending.push({ resolve: () => resolve(unlisten) }));
    }),
  };
});

vi.mock("@tauri-apps/api/event", () => ({ emit: tauri.emit, listen: tauri.listen }));
vi.stubGlobal("BroadcastChannel", class {
  postMessage() {}
  close() {}
});

import { onCommand, onStateUpdate, sendCommand } from "@/lib/broadcast.js";

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("broadcast inside Tauri", () => {
  it("emits commands as Tauri events", async () => {
    await settle();
    sendCommand({ type: "request-state" });
    expect(tauri.emit).toHaveBeenCalledWith("flux-command", { type: "request-state" });
  });

  it("delivers Tauri events to subscribers", async () => {
    const callback = vi.fn();
    onStateUpdate(callback);
    await vi.waitFor(() => expect(tauri.handlers.has("flux-state")).toBe(true));

    tauri.handlers.get("flux-state")!({ payload: { type: "voice-state" } });
    expect(callback).toHaveBeenCalledWith({ type: "voice-state" });
  });

  it("removes a listener that finishes registering after unsubscribe", async () => {
    const stop = onCommand(vi.fn());
    await vi.waitFor(() => expect(tauri.pending.length).toBeGreaterThan(0));
    stop();
    tauri.pending.forEach(({ resolve }) => resolve());
    await settle();

    expect(tauri.unlisten).toHaveBeenCalled();
  });
});
