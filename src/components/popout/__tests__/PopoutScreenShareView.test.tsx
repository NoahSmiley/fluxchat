import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

const mocks = vi.hoisted(() => ({
  listener: null as ((message: unknown) => void) | null,
  getVoiceToken: vi.fn(),
  setTitle: vi.fn(async (_title: string) => {}),
  /** The pop-out's verified frames, as its room's worker would feed them. */
  frames: null as import("@/lib/e2ee/verified-frames.js").VerifiedFrames | null,
  /** The last room the pop-out made. */
  room: null as { emit(event: string, ...args: unknown[]): void; remoteParticipants: Map<string, unknown>; disconnected: boolean; localParticipant: { identity: string } } | null,
  /** What identity LiveKit gives the pop-out's room. */
  viewerIdentity: "me-viewer",
}));

vi.mock("@/lib/broadcast.js", () => ({
  onStateUpdate: (callback: (message: unknown) => void) => {
    mocks.listener = callback;
    return () => { mocks.listener = null; };
  },
  sendCommand: vi.fn(),
}));
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/stores/voice/e2ee.js", async () => {
  const { VerifiedFrames } = await import("@/lib/e2ee/verified-frames.js");
  const { screenSenderOf } = await import("@/stores/voice/stream-identity.js");
  return {
    encryptedRoom: () => undefined,
    screenRoomFrames: () => (mocks.frames = new VerifiedFrames(screenSenderOf)),
  };
});
vi.mock("@/lib/e2ee/livekit-keys.js", () => ({ FluxKeyProvider: class { async setKey() {} async retain() {} } }));
vi.mock("@/stores/voice/decode-caps.js", () => ({ reportDecoders: vi.fn(async () => {}) }));
vi.mock("@/stores/voice/playout.js", () => ({ playScreenShareAtOnce: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: mocks.setTitle, close: vi.fn(async () => {}), setFullscreen: vi.fn(async () => {}) }),
}));
vi.mock("livekit-client", () => {
  class Room {
    remoteParticipants = new Map();
    localParticipant = { identity: mocks.viewerIdentity };
    disconnected = false;
    private handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    constructor() {
      mocks.room = this;
    }
    on(event: string, handler: (...args: unknown[]) => void) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(handler);
      return this;
    }
    off(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.get(event)?.delete(handler);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }
    async setE2EEEnabled() {}
    async connect() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  return {
    Room,
    RoomEvent: {
      TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed", Disconnected: "disconnected",
      ParticipantDisconnected: "participantDisconnected", Reconnected: "reconnected",
    },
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
    selfId: "me",
    screenSharerParticipantId: "maya",
    screenSharerIdentity: "maya-stream",
    screenSharerUsername: "maya",
  });
}

const buttonNamed = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);

beforeEach(() => {
  mocks.getVoiceToken.mockReset();
  mocks.setTitle.mockClear();
  mocks.viewerIdentity = "me-viewer";
  mocks.room = null;
});

/** maya's native stream in the pop-out's room, subscribed. */
function mayaStreams() {
  const track = { mediaStreamID: "MS_maya", source: "screen_share", attach: vi.fn(), detach: vi.fn() };
  const publication = { trackSid: "TR_maya", source: "screen_share", isEncrypted: true, track };
  mocks.room!.remoteParticipants.set("maya-stream", { identity: "maya-stream", getTrackPublication: () => publication });
  mocks.room!.emit("trackSubscribed", track, publication, { identity: "maya-stream" });
  return track;
}

function group(members: string[] | null, epoch = 4) {
  mocks.listener?.({ type: "screen-keys", keys: [], group: members && { epoch, members, liveEpochs: [epoch] } });
}

describe("the pop-out viewer", () => {
  it("shows a stream only once it decrypts under a current key, from a member", async () => {
    mocks.getVoiceToken.mockResolvedValue({ token: "t", url: "ws://lk" });
    render(<PopoutScreenShareView />);
    await act(async () => showMaya());
    await vi.waitFor(() => expect(mocks.room).not.toBeNull());
    const track = mayaStreams();
    // The server says it is encrypted; nothing has decrypted, and there is no group yet.
    await act(async () => {});
    expect(track.attach).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Live");

    await act(async () => group(["me", "maya"]));
    expect(track.attach).not.toHaveBeenCalled();
    // Decrypted under a key from long ago: still nothing.
    await act(async () => mocks.frames!.noteDecrypted("maya-stream", "MS_maya", 1));
    expect(track.attach).not.toHaveBeenCalled();
    await act(async () => mocks.frames!.noteDecrypted("maya-stream", "MS_maya", 4));
    expect(track.attach).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Live");

    // maya left the group: taken down at once.
    await act(async () => group(["me"], 5));
    expect(track.detach).toHaveBeenCalled();
    expect(container.textContent).not.toContain("Live");
  });

  it("watches only as our own viewer: another identity is disconnected, at connect or on a reconnect", async () => {
    mocks.getVoiceToken.mockResolvedValue({ token: "t", url: "ws://lk" });
    mocks.viewerIdentity = "maya";
    render(<PopoutScreenShareView />);
    await act(async () => showMaya());
    await vi.waitFor(() => expect(mocks.room?.disconnected).toBe(true));
    // Nothing follows maya's stream on that connection.
    const wrong = mocks.room!;
    const track = mayaStreams();
    await act(async () => group(["me", "maya"]));
    await act(async () => mocks.frames!.noteDecrypted("maya-stream", "MS_maya", 4));
    expect(track.attach).not.toHaveBeenCalled();
    expect(wrong.disconnected).toBe(true);
  });

  it("disconnects when a reconnect makes it someone else", async () => {
    mocks.getVoiceToken.mockResolvedValue({ token: "t", url: "ws://lk" });
    render(<PopoutScreenShareView />);
    await act(async () => showMaya());
    await vi.waitFor(() => expect(mocks.room).not.toBeNull());
    await act(async () => {});
    expect(mocks.room!.disconnected).toBe(false);
    mocks.room!.localParticipant.identity = "maya";
    await act(async () => mocks.room!.emit("reconnected"));
    expect(mocks.room!.disconnected).toBe(true);
  });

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
