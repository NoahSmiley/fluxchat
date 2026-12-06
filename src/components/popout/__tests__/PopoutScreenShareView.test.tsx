import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

const mocks = vi.hoisted(() => ({
  listener: null as ((message: unknown) => void) | null,
  getVoiceToken: vi.fn(),
  setTitle: vi.fn(async (_title: string) => {}),
}));

vi.mock("@/lib/broadcast.js", () => ({
  onStateUpdate: (callback: (message: unknown) => void) => {
    mocks.listener = callback;
    return () => { mocks.listener = null; };
  },
  sendCommand: vi.fn(),
}));
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/stores/voice/e2ee.js", () => ({ encryptedRoom: () => undefined }));
vi.mock("@/lib/e2ee/livekit-keys.js", () => ({ FluxKeyProvider: class { async setKey() {} } }));
vi.mock("@/stores/voice/decode-caps.js", () => ({ reportDecoders: vi.fn(async () => {}) }));
vi.mock("@/stores/voice/playout.js", () => ({ playScreenShareAtOnce: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: mocks.setTitle, close: vi.fn(async () => {}), setFullscreen: vi.fn(async () => {}) }),
}));
vi.mock("livekit-client", () => {
  class Room {
    remoteParticipants = new Map();
    on() { return this; }
    async setE2EEEnabled() {}
    async connect() {}
    disconnect() {}
  }
  return {
    Room,
    RoomEvent: { TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed", Disconnected: "disconnected" },
    Track: { Source: { ScreenShare: "screen_share" } },
  };
});

import { container, render, setupRender } from "@/test/render.js";
import { PopoutScreenShareView } from "../PopoutScreenShareView.js";

setupRender();

/** The main window says whose screen to show. */
function showMaya() {
  mocks.listener?.({
    type: "voice-state",
    connectedChannelId: "vc",
    screenSharerParticipantId: "maya",
    screenSharerIdentity: "maya-stream",
    screenSharerUsername: "maya",
  });
}

const buttonNamed = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);

beforeEach(() => {
  mocks.getVoiceToken.mockReset();
  mocks.setTitle.mockClear();
});

describe("the pop-out viewer", () => {
  it("is titled after whose screen it shows", async () => {
    mocks.getVoiceToken.mockResolvedValue({ token: "t", url: "ws://lk" });
    render(<PopoutScreenShareView />);
    await act(async () => showMaya());

    await vi.waitFor(() => expect(mocks.setTitle).toHaveBeenLastCalledWith("maya's screen"));
    // The system's title bar names it, and nothing is live yet: no bar of the viewer's own.
    expect(container.querySelector(".popout-viewer-bar")).toBeNull();
    expect(container.textContent).not.toContain("maya's screen");
  });

  it("offers Retry when it can't connect, and connects again on it", async () => {
    mocks.getVoiceToken.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ token: "t", url: "ws://lk" });
    render(<PopoutScreenShareView />);
    await act(async () => showMaya());

    expect(container.textContent).toContain("Couldn't connect to the stream");
    const retry = buttonNamed("Retry");
    expect(retry).toBeDefined();

    await act(async () => retry!.click());
    expect(mocks.getVoiceToken).toHaveBeenCalledTimes(2);
    expect(mocks.getVoiceToken).toHaveBeenLastCalledWith("vc", { viewer: true });
    expect(buttonNamed("Retry")).toBeUndefined();
  });
});
