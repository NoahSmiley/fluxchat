import { act } from "react";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { Titlebar } from "@/components/Titlebar.js";
import { useUpdatesStore, type UpdateStatus } from "@/stores/updates.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const READY: UpdateStatus = {
  version: "0.8.4",
  state: "ready",
  available: "0.9.0",
  progress: null,
  lastCheck: 1_000,
  error: null,
};

const restartButton = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Restart to update");

beforeEach(() => {
  vi.clearAllMocks();
  useUpdatesStore.setState({ status: null, restarting: false, restartError: null });
  useVoiceStore.setState({ connectedChannelId: null });
});

describe("Titlebar", () => {
  it("keeps the window buttons out of the tab order, as the system's own are, and the zoom controls in it", () => {
    render(<Titlebar />);
    const windowButtons = [...container.querySelectorAll<HTMLButtonElement>(".mac-dot, .window-control")];
    expect(windowButtons.length).toBe(3);
    for (const button of windowButtons) expect(button.tabIndex, button.getAttribute("aria-label")!).toBe(-1);
    const zoom = [...container.querySelectorAll<HTMLButtonElement>(".zoom-controls button")];
    expect(zoom.map((b) => b.tabIndex)).toEqual([0, 0, 0]);
  });

  it("offers Restart to update once an update is ready, and restarts on it", async () => {
    render(<Titlebar />);
    expect(restartButton()).toBeUndefined();
    act(() => useUpdatesStore.setState({ status: { ...READY, state: "downloading", progress: 40 } }));
    expect(restartButton(), "nothing while it downloads").toBeUndefined();
    act(() => useUpdatesStore.setState({ status: READY }));
    await act(async () => restartButton()!.click());
    expect(invoke).toHaveBeenCalledWith("update_restart");
  });

  it("never offers it during a call; it comes back once the call is over", () => {
    useVoiceStore.setState({ connectedChannelId: "room-1" });
    useUpdatesStore.setState({ status: READY });
    render(<Titlebar />);
    expect(restartButton()).toBeUndefined();
    act(() => useVoiceStore.setState({ connectedChannelId: null }));
    expect(restartButton()).toBeDefined();
  });
});
