import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { PresenceStatus } from "@/types/shared.js";

vi.mock("@/stores/voice/index.js", async () => {
  const { create } = await import("zustand");
  return { useVoiceStore: create(() => ({ lastSpokeAt: 0 })) };
});

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useIdleDetection } from "@/hooks/useIdleDetection.js";
import { render, setupRender } from "@/test/render.js";

setupRender();

const ME = "u1";
const setMyStatus = vi.fn();

function Watcher() {
  useIdleDetection();
  return null;
}

/** Launches the app with the system reporting `idleMs` since the last input. */
async function launch(status: PresenceStatus, idleMs: number) {
  useChatStore.setState({ userStatuses: { [ME]: status }, setMyStatus });
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "get_system_idle_ms" ? idleMs : undefined));
  render(<Watcher />);
  // The first check runs once the desktop app's IPC is ready, five seconds in.
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("get_system_idle_ms"));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  useAuthStore.setState({ user: { id: ME, email: "me@test.com", username: "me" } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useIdleDetection", () => {
  it("goes idle after ten minutes without input, and remembers that it did", async () => {
    await launch("online", 11 * 60_000);
    expect(setMyStatus).toHaveBeenCalledWith("idle");
    expect(localStorage.getItem("flux-auto-idle")).toBe(ME);
  });

  it("returns to online on the first input after a restart that found it idle", async () => {
    localStorage.setItem("flux-auto-idle", ME);
    await launch("idle", 2_000);
    expect(setMyStatus).toHaveBeenCalledWith("online");
    expect(localStorage.getItem("flux-auto-idle")).toBeNull();
  });

  it("leaves an idle status you picked yourself", async () => {
    await launch("idle", 2_000);
    expect(setMyStatus).not.toHaveBeenCalled();
  });

  it("leaves a status you picked after the automatic idle", async () => {
    localStorage.setItem("flux-auto-idle", ME);
    await launch("dnd", 2_000);
    expect(setMyStatus).not.toHaveBeenCalled();
    expect(localStorage.getItem("flux-auto-idle")).toBeNull();
  });
});
