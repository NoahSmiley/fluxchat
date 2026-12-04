import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Room } from "livekit-client";
import type { VoiceStore } from "@/stores/voice/types.js";
import { FakeRoom } from "./voice-fakes.js";

const sounds = vi.hoisted(() => ({
  playWatchStartSound: vi.fn(),
  playWatchStopSound: vi.fn(),
  playViewerJoinSound: vi.fn(),
  playViewerLeaveSound: vi.fn(),
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/sounds.js", () => sounds);
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));

import {
  WATCHING_ATTRIBUTE, WATCH_SETTLE_MS, bindWatching, formatWatching, noteFullView, parseWatching, resetWatching,
} from "@/stores/voice/watching.js";

interface State {
  connectedChannelId: string | null;
  isDeafened: boolean;
  room: Room | null;
  screenRoom: Room | null;
  screenSharers: { participantId: string }[];
}

function setup(overrides: Partial<State> = {}) {
  const room = new FakeRoom();
  room.localParticipant.identity = "me";
  const state: State = {
    connectedChannelId: "ch1",
    isDeafened: false,
    room: room as unknown as Room,
    screenRoom: null,
    screenSharers: [],
    ...overrides,
  };
  const store = { getState: () => state } as unknown as VoiceStore;
  bindWatching(room as unknown as Room, store);
  return { room, state };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetWatching();
  for (const fn of Object.values(sounds)) fn.mockClear();
});

afterEach(() => vi.useRealTimers());

describe("the attribute", () => {
  it("reads and writes members, ignoring blanks", () => {
    expect([...parseWatching(" bob, ,carol")]).toEqual(["bob", "carol"]);
    expect(parseWatching(undefined).size).toBe(0);
    expect(formatWatching(new Set(["carol", "bob"]))).toBe("bob,carol");
  });
});

describe("what we watch", () => {
  it("tells the room and plays a cue as we open and close a stream", async () => {
    const { room } = setup();
    noteFullView("bob-stream", "me", 1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ [WATCHING_ATTRIBUTE]: "bob" });
    expect(sounds.playWatchStartSound).toHaveBeenCalledTimes(1);

    noteFullView("bob-stream", "me", -1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ [WATCHING_ATTRIBUTE]: "" });
    expect(sounds.playWatchStopSound).toHaveBeenCalledTimes(1);
  });

  it("treats a tile that moves (closes and opens again) as no change", async () => {
    const { room } = setup();
    noteFullView("bob", "me", 1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    room.localParticipant.setAttributes.mockClear();
    sounds.playWatchStartSound.mockClear();

    noteFullView("bob", "me", -1);
    noteFullView("bob", "me", 1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    expect(room.localParticipant.setAttributes).not.toHaveBeenCalled();
    expect(sounds.playWatchStartSound).not.toHaveBeenCalled();
    expect(sounds.playWatchStopSound).not.toHaveBeenCalled();
  });

  it("doesn't count our own stream, and stays quiet while deafened", async () => {
    const { room } = setup({ isDeafened: true });
    noteFullView("me-stream", "me", 1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    expect(room.localParticipant.setAttributes).not.toHaveBeenCalled();

    noteFullView("bob", "me", 1);
    await vi.advanceTimersByTimeAsync(WATCH_SETTLE_MS);
    expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ [WATCHING_ATTRIBUTE]: "bob" });
    expect(sounds.playWatchStartSound).not.toHaveBeenCalled();
  });
});

describe("who watches ours", () => {
  it("plays a cue as people start and stop watching while we stream", () => {
    const { room } = setup({ screenSharers: [{ participantId: "me" }] });
    const bob = room.addRemote("bob");
    bob.attributes = { [WATCHING_ATTRIBUTE]: "me" };
    room.emit("participantAttributesChanged", { [WATCHING_ATTRIBUTE]: "me" }, bob);
    expect(sounds.playViewerJoinSound).toHaveBeenCalledTimes(1);

    // Bob's pop-out watching too: still one viewer, no second cue.
    const popout = room.addRemote("bob-viewer");
    popout.attributes = { [WATCHING_ATTRIBUTE]: "me" };
    room.emit("participantAttributesChanged", { [WATCHING_ATTRIBUTE]: "me" }, popout);
    expect(sounds.playViewerJoinSound).toHaveBeenCalledTimes(1);

    bob.attributes = { [WATCHING_ATTRIBUTE]: "carol" };
    room.emit("participantAttributesChanged", { [WATCHING_ATTRIBUTE]: "carol" }, bob);
    expect(sounds.playViewerLeaveSound).not.toHaveBeenCalled();
    room.emit("participantDisconnected", popout);
    expect(sounds.playViewerLeaveSound).toHaveBeenCalledTimes(1);
  });

  it("is quiet when we aren't streaming, and for other attributes", () => {
    const { room } = setup();
    const bob = room.addRemote("bob");
    bob.attributes = { [WATCHING_ATTRIBUTE]: "me" };
    room.emit("participantAttributesChanged", { [WATCHING_ATTRIBUTE]: "me" }, bob);
    room.emit("participantAttributesChanged", { "flux.decode": "h264" }, bob);
    expect(sounds.playViewerJoinSound).not.toHaveBeenCalled();
  });

  it("gives no cue for people already watching when we join", () => {
    const { room, state } = setup({ screenSharers: [{ participantId: "me" }] });
    const bob = room.addRemote("bob");
    bob.attributes = { [WATCHING_ATTRIBUTE]: "me" };
    sounds.playViewerJoinSound.mockClear();
    room.emit("connected");
    expect(sounds.playViewerJoinSound).not.toHaveBeenCalled();
    // ...but they leaving is heard.
    state.screenSharers = [{ participantId: "me" }];
    room.emit("participantDisconnected", bob);
    expect(sounds.playViewerLeaveSound).toHaveBeenCalledTimes(1);
  });
});
