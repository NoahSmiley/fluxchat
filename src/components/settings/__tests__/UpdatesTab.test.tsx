import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useUpdatesStore, type UpdateStatus } from "@/stores/updates.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { render, setupRender } from "@/test/render.js";
import { lastChecked, UpdatesTab } from "../UpdatesTab.js";

setupRender();

const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);
const MINUTE = 60_000;
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);

function show(status: Partial<UpdateStatus>) {
  useUpdatesStore.setState({
    status: { version: "0.8.4", state: "up-to-date", available: null, progress: null, lastCheck: NOW - 5 * MINUTE, error: null, ...status },
  });
  render(<UpdatesTab />);
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.setSystemTime(NOW);
  useUpdatesStore.setState({ status: null, restarting: false, restartError: null });
  useVoiceStore.setState({ connectedChannelId: null });
});

describe("Settings, Updates", () => {
  it("shows the version, where updates stand and the last check", async () => {
    show({});
    expect(text()).toContain("Flux 0.8.4");
    expect(text()).toContain("You're up to date. Last checked 5 minutes ago.");
    await act(async () => button("Check now")!.click());
    expect(invoke).toHaveBeenCalledWith("update_check_now");
  });

  it("shows the last error under it", () => {
    show({ state: "failed", error: "The update check failed: error sending request" });
    expect(text()).toContain("The last try didn't work. Last checked 5 minutes ago.");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The update check failed: error sending request");
  });

  it("shows a download's progress, then the update ready to go in", async () => {
    show({ state: "downloading", available: "0.9.0", progress: 30 });
    expect(text()).toContain("Downloading Flux 0.9.0…");
    expect(document.querySelector('[aria-label="Downloading the update"]')?.getAttribute("aria-valuenow")).toBe("30");
    act(() => useUpdatesStore.setState((s) => ({ status: { ...s.status!, state: "ready", progress: null } })));
    expect(text()).toContain("Flux 0.9.0 is ready. It goes in when Flux restarts.");
    await act(async () => button("Restart to update")!.click());
    expect(invoke).toHaveBeenCalledWith("update_restart");
  });

  it("holds Restart to update until a call is over", () => {
    useVoiceStore.setState({ connectedChannelId: "room-1" });
    show({ state: "ready", available: "0.9.0" });
    expect(button("Restart to update")).toBeUndefined();
    expect(button("After the call")!.disabled).toBe(true);
  });

  it("says the last check plainly", () => {
    expect(lastChecked(null, NOW)).toBe("Not checked yet.");
    expect(lastChecked(NOW - 20_000, NOW)).toBe("Last checked just now.");
    expect(lastChecked(NOW - MINUTE, NOW)).toBe("Last checked 1 minute ago.");
    expect(lastChecked(NOW - 3 * 60 * MINUTE, NOW)).toBe("Last checked 3 hours ago.");
    expect(lastChecked(NOW - 3 * 24 * 60 * MINUTE, NOW)).toMatch(/^Last checked on .*8\.$/);
  });
});
