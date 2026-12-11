import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

/**
 * The floating player and the pop-out: where a watched stream shows when the Streams tab doesn't,
 * and the ways out of watching that are theirs (close, and closing the pop-out's window).
 */

const tauri = vi.hoisted(() => ({
  destroyed: [] as (() => void)[],
  close: vi.fn(async () => {}),
  setTitle: vi.fn(async () => {}),
  invoke: vi.fn(async (_command: string, _args?: unknown) => {}),
}));

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/window", () => ({
  Window: { getByLabel: async () => ({ close: tauri.close, setTitle: tauri.setTitle }) },
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (event: string, handler: () => void, options?: { target?: { label?: string } }) => {
    if (event === "tauri://destroyed" && options?.target?.label === "popout-screenshare") tauri.destroyed.push(handler);
    return () => {};
  }),
}));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { container, render, setupRender } from "@/test/render.js";
import { FloatingStream } from "../FloatingStream.js";
import { bringBackStream, followPopout, popOutStream } from "../watchActions.js";

setupRender();

const maya = { participantId: "maya", identity: "maya-stream", username: "maya" };
const voiceInitial = useVoiceStore.getState();
const picture = () => container.querySelector(".floating-stream-pip");
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label)!;
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  useVoiceStore.setState(voiceInitial, true);
  useVoiceStore.setState({ connectedChannelId: "vc", screenSharers: [maya] });
  useCallTabRequest.setState({ tab: null, shown: null });
  tauri.destroyed = [];
  tauri.close.mockClear();
  tauri.invoke.mockClear();
});

describe("the floating player", () => {
  it("shows nothing for a stream you haven't chosen", () => {
    render(<FloatingStream />);
    expect(picture()).toBeNull();
  });

  it("floats the stream you watch on the main view's stage while you look elsewhere", () => {
    useVoiceStore.getState().watchScreenShare("maya");
    render(<FloatingStream />);
    expect(picture()?.parentElement?.className).toBe("floating-stream-stage");
    expect(picture()?.getAttribute("aria-label")).toBe("maya's screen, picture in picture");
  });

  it("gives way to the call's Streams tab, and comes back over the other tabs", () => {
    useVoiceStore.getState().watchScreenShare("maya");
    render(<FloatingStream />);
    act(() => useCallTabRequest.setState({ shown: "streams" }));
    expect(picture()).toBeNull();
    for (const tab of ["voice", "music", "sounds"] as const) {
      act(() => useCallTabRequest.setState({ shown: tab }));
      expect(picture()).not.toBeNull();
    }
    expect(useVoiceStore.getState().watchedScreenShare).toBe("maya");
  });

  it("stops watching when you close it", () => {
    useVoiceStore.getState().watchScreenShare("maya");
    render(<FloatingStream />);
    act(() => button("Stop watching").click());
    expect(picture()).toBeNull();
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();
  });

  it("goes with the stream", () => {
    useVoiceStore.getState().watchScreenShare("maya");
    render(<FloatingStream />);
    act(() => useVoiceStore.setState({ screenSharers: [], watchedScreenShare: null }));
    expect(picture()).toBeNull();
  });
});

describe("the pop-out", () => {
  it("moves the stream to its own window and back, still watching, with nothing floating meanwhile", async () => {
    useVoiceStore.getState().watchScreenShare("maya");
    render(<FloatingStream />);
    await act(async () => popOutStream("maya"));
    expect(tauri.invoke).toHaveBeenCalledWith("open_popout_window", { windowType: "screenshare" });
    expect(useVoiceStore.getState()).toMatchObject({ watchedScreenShare: "maya", streamPoppedOut: true });
    expect(picture()).toBeNull();

    await act(async () => bringBackStream());
    await act(flush);
    expect(tauri.close).toHaveBeenCalled();
    expect(useVoiceStore.getState()).toMatchObject({ watchedScreenShare: "maya", streamPoppedOut: false });
    expect(picture()).not.toBeNull();
  });

  it("stops watching when its window is closed with its close button, and not when we closed it", async () => {
    const stop = followPopout();
    await act(flush);
    useVoiceStore.getState().watchScreenShare("maya");
    await popOutStream("maya");

    // Brought back: the window we close changes nothing.
    bringBackStream();
    tauri.destroyed.forEach((h) => h());
    expect(useVoiceStore.getState().watchedScreenShare).toBe("maya");

    // Out again, and closed by its own close button: watching ends.
    await popOutStream("maya");
    tauri.destroyed.forEach((h) => h());
    expect(useVoiceStore.getState()).toMatchObject({ watchedScreenShare: null, streamPoppedOut: false });
    stop();
  });

  it("keeps the stream here when its window can't open", async () => {
    tauri.invoke.mockRejectedValueOnce(new Error("no window"));
    useVoiceStore.getState().watchScreenShare("maya");
    await popOutStream("maya");
    expect(useVoiceStore.getState()).toMatchObject({ watchedScreenShare: "maya", streamPoppedOut: false });
  });
});
