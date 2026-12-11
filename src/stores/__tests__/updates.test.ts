import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useUIStore } from "@/stores/ui.js";
import { startUpdates, useUpdatesStore, type UpdateStatus } from "@/stores/updates.js";

const STATUS: UpdateStatus = {
  version: "0.8.4",
  state: "up-to-date",
  available: null,
  progress: null,
  lastCheck: 1_000,
  error: null,
};

/** The shell's `update-status` listener, once the store has asked for it. */
let hear: ((status: UpdateStatus) => void) | null = null;
const unlisten = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  hear = null;
  useUpdatesStore.setState({ status: null, restarting: false, restartError: null });
  useUIStore.setState({ betaUpdates: false });
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    if (event === "update-status") hear = (payload) => handler({ event, id: 0, payload } as never);
    return unlisten;
  });
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "update_status" ? STATUS : undefined));
});

let stop: (() => void) | null = null;
afterEach(() => stop?.());

describe("updates in the page", () => {
  it("reads where updates stand, then follows the shell's word on it", async () => {
    stop = startUpdates();
    await vi.waitFor(() => expect(useUpdatesStore.getState().status).toEqual(STATUS));
    hear!({ ...STATUS, state: "ready", available: "0.9.0" });
    expect(useUpdatesStore.getState().status?.available).toBe("0.9.0");
  });

  it("tells the shell the channel picked, at once and on every change", async () => {
    useUIStore.setState({ betaUpdates: true });
    stop = startUpdates();
    expect(invoke).toHaveBeenCalledWith("update_set_channel", { beta: true });
    useUIStore.getState().setBetaUpdates(false);
    expect(invoke).toHaveBeenLastCalledWith("update_set_channel", { beta: false });
    stop();
    stop = null;
    useUIStore.getState().setBetaUpdates(true);
    expect(invoke).not.toHaveBeenLastCalledWith("update_set_channel", { beta: true });
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalled());
  });

  it("says why Restart to update didn't, when the shell refuses it", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "update_restart") throw "Flux restarts to update once the call is over.";
    });
    await useUpdatesStore.getState().restart();
    expect(invoke).toHaveBeenCalledWith("update_restart");
    expect(useUpdatesStore.getState()).toMatchObject({
      restarting: false,
      restartError: "Flux restarts to update once the call is over.",
    });
  });

  it("asks the shell to check now", async () => {
    await useUpdatesStore.getState().checkNow();
    expect(invoke).toHaveBeenCalledWith("update_check_now");
  });
});
