import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Room } from "livekit-client";
import { createStore } from "zustand/vanilla";
import type { ScreenShareInfo, VoiceState, VoiceStore } from "@/stores/voice/types.js";
import { FakeRemoteParticipant, FakeRoom } from "./voice-fakes.js";

/**
 * Watching (docs/DESIGN.md, "Watching"): what we tell the room and hear as we start and stop, and,
 * while we stream, what we hear as others do. Watching is the store's choice, never where the
 * stream shows, so tabs, theatre mode and the pop-out never touch it; a viewer dropping out and
 * back within the grace is no change.
 */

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
  RECONNECT_GRACE_MS, SUBSCRIBES_ATTRIBUTE, WATCHING_ATTRIBUTE, bindWatching, formatWatching, parseWatching, streamCopies,
} from "@/stores/voice/watching.js";

type State = Pick<VoiceState,
  "connectedChannelId" | "isDeafened" | "screenSharers" | "watchedScreenShare" | "streamPoppedOut" | "theatreMode" | "streamViewers">;

const sharer = (id: string): ScreenShareInfo => ({ participantId: id, identity: `${id}-stream`, username: id });

function setup(overrides: Partial<State> = {}) {
  const room = new FakeRoom();
  room.localParticipant.identity = "me";
  const store = createStore<State>(() => ({
    connectedChannelId: "ch1",
    isDeafened: false,
    screenSharers: [sharer("bob"), sharer("carol")],
    watchedScreenShare: null,
    streamPoppedOut: false,
    theatreMode: false,
    streamViewers: {},
    ...overrides,
  }));
  const unbind = bindWatching(room as unknown as Room, store as unknown as VoiceStore);
  return { room, store, unbind };
}

/** What we last told the room we watch. */
const told = (room: FakeRoom) => room.localParticipant.setAttributes.mock.calls.map(([a]) => a[WATCHING_ATTRIBUTE]);
const heard = () => Object.fromEntries(Object.entries(sounds).map(([name, fn]) => [name, fn.mock.calls.length]));
const quiet = { playWatchStartSound: 0, playWatchStopSound: 0, playViewerJoinSound: 0, playViewerLeaveSound: 0 };

/** Someone in the screen room saying what they watch. */
function says(room: FakeRoom, participant: FakeRemoteParticipant, watching: string) {
  participant.attributes = { ...participant.attributes, [WATCHING_ATTRIBUTE]: watching };
  room.emit("participantAttributesChanged", { [WATCHING_ATTRIBUTE]: watching }, participant);
}

/** Someone joining the screen room already saying what they watch (as after a reconnect). */
function joins(room: FakeRoom, identity: string, watching: string) {
  const participant = new FakeRemoteParticipant(identity);
  participant.attributes = { [WATCHING_ATTRIBUTE]: watching };
  room.remoteParticipants.set(identity, participant);
  room.emit("participantConnected", participant);
  return participant;
}

function leaves(room: FakeRoom, participant: FakeRemoteParticipant) {
  room.remoteParticipants.delete(participant.identity);
  room.emit("participantDisconnected", participant);
}

beforeEach(() => {
  vi.useFakeTimers();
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
  it("tells the room and plays a cue as we start and stop watching, once each", () => {
    const { room, store } = setup();
    store.setState({ watchedScreenShare: "bob" });
    expect(told(room)).toEqual(["bob"]);
    expect(sounds.playWatchStartSound).toHaveBeenCalledTimes(1);

    store.setState({ watchedScreenShare: null });
    expect(told(room)).toEqual(["bob", ""]);
    expect(heard()).toEqual({ ...quiet, playWatchStartSound: 1, playWatchStopSound: 1 });
  });

  it("changes nothing and plays nothing for tab switches, theatre mode or the pop-out", () => {
    const { room, store } = setup();
    store.setState({ watchedScreenShare: "bob" });
    room.localParticipant.setAttributes.mockClear();
    sounds.playWatchStartSound.mockClear();

    // Theatre on and off, out to its own window and back: still watching, and so nothing said.
    store.setState({ theatreMode: true });
    store.setState({ theatreMode: false });
    store.setState({ streamPoppedOut: true });
    store.setState({ streamPoppedOut: false });
    vi.advanceTimersByTime(10_000);
    expect(room.localParticipant.setAttributes).not.toHaveBeenCalled();
    expect(heard()).toEqual(quiet);
  });

  it("ends the first stream when we watch another: one start, and the room hears the switch", () => {
    const { room, store } = setup();
    store.setState({ watchedScreenShare: "bob" });
    store.setState({ watchedScreenShare: "carol" });
    expect(told(room)).toEqual(["bob", "carol"]);
    expect(heard()).toEqual({ ...quiet, playWatchStartSound: 2 });
  });

  it("stops once when the stream ends, under the stream's own end cue rather than ours", () => {
    const { room, store } = setup();
    store.setState({ watchedScreenShare: "bob" });
    store.setState({ screenSharers: [sharer("carol")], watchedScreenShare: null });
    expect(told(room)).toEqual(["bob", ""]);
    expect(sounds.playWatchStopSound).not.toHaveBeenCalled();
  });

  it("says it again after a reconnect, which needs no cue", () => {
    const { room, store } = setup();
    store.setState({ watchedScreenShare: "bob" });
    sounds.playWatchStartSound.mockClear();
    room.emit("reconnected");
    expect(told(room)).toEqual(["bob", "bob"]);
    expect(heard()).toEqual(quiet);
  });

  it("never counts our own stream (a local picture), and stays quiet while deafened", () => {
    const { room, store } = setup({ isDeafened: true, screenSharers: [sharer("me"), sharer("bob")] });
    store.setState({ watchedScreenShare: "me" });
    expect(room.localParticipant.setAttributes).not.toHaveBeenCalled();
    store.setState({ watchedScreenShare: "bob" });
    expect(told(room)).toEqual(["bob"]);
    expect(heard()).toEqual(quiet);
  });

  it("counts who watches each stream, us included", () => {
    const { room, store } = setup();
    const dan = room.addRemote("dan");
    says(room, dan, "bob");
    store.setState({ watchedScreenShare: "bob" });
    expect(store.getState().streamViewers).toEqual({ bob: ["dan", "me"], carol: [] });
    says(room, dan, "carol");
    expect(store.getState().streamViewers).toEqual({ bob: ["me"], carol: ["dan"] });
  });
});

describe("who watches ours", () => {
  const streaming = { screenSharers: [sharer("me")] };

  it("plays a cue as people start and stop watching while we stream, once per person", () => {
    const { room } = setup(streaming);
    const bob = room.addRemote("bob");
    says(room, bob, "me");
    expect(sounds.playViewerJoinSound).toHaveBeenCalledTimes(1);

    // Bob's pop-out saying so too: still one viewer, no second cue.
    const popout = room.addRemote("bob-viewer");
    says(room, popout, "me");
    leaves(room, popout);
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 2);
    expect(heard()).toEqual({ ...quiet, playViewerJoinSound: 1 });

    // Stop watching (or closing the floating player or the pop-out, which is the same): one stop, at once.
    says(room, bob, "");
    expect(heard()).toEqual({ ...quiet, playViewerJoinSound: 1, playViewerLeaveSound: 1 });
  });

  it("plays exactly one stop for each way watching ends", () => {
    const { room, store } = setup({ screenSharers: [sharer("me"), sharer("carol")] });
    const bob = room.addRemote("bob");
    const stops = () => sounds.playViewerLeaveSound.mock.calls.length;

    // Stop watching, closing the floating player, closing the pop-out: the attribute empties.
    says(room, bob, "me");
    says(room, bob, "");
    expect(stops()).toBe(1);

    // Watching another stream.
    says(room, bob, "me");
    says(room, bob, "carol");
    expect(stops()).toBe(2);

    // Leaving the call: heard once the grace has passed, not before, and only once.
    says(room, bob, "me");
    leaves(room, bob);
    vi.advanceTimersByTime(RECONNECT_GRACE_MS - 1);
    expect(stops()).toBe(2);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 3);
    expect(stops()).toBe(3);

    // The stream ending: they stop, and we hear our stream's end cue, no viewer cue.
    const dan = room.addRemote("dan");
    says(room, dan, "me");
    store.setState({ screenSharers: [sharer("carol")] });
    says(room, dan, "");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 2);
    expect(stops()).toBe(3);
    expect(sounds.playViewerJoinSound).toHaveBeenCalledTimes(4);
  });

  it("plays nothing for a viewer who drops out and is back within the grace", () => {
    const { room } = setup(streaming);
    const bob = room.addRemote("bob");
    says(room, bob, "me");
    sounds.playViewerJoinSound.mockClear();

    leaves(room, bob);
    vi.advanceTimersByTime(RECONNECT_GRACE_MS - 500);
    joins(room, "bob", "me");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 2);
    expect(heard()).toEqual(quiet);
  });

  it("plays nothing when our own connection drops everyone and gets them back", () => {
    const { room } = setup(streaming);
    const bob = room.addRemote("bob");
    const carol = room.addRemote("carol");
    says(room, bob, "me");
    says(room, carol, "me");
    sounds.playViewerJoinSound.mockClear();

    leaves(room, bob);
    leaves(room, carol);
    vi.advanceTimersByTime(1500);
    joins(room, "bob", "me");
    joins(room, "carol", "me");
    vi.advanceTimersByTime(RECONNECT_GRACE_MS * 2);
    expect(heard()).toEqual(quiet);
  });

  it("is quiet when we aren't streaming, and for other attributes", () => {
    const { room } = setup();
    const bob = room.addRemote("bob");
    says(room, bob, "me");
    room.emit("participantAttributesChanged", { "flux.decode": "h264" }, bob);
    expect(heard()).toEqual(quiet);
  });

  it("gives no cue for people already watching when we join", () => {
    const { room } = setup(streaming);
    const bob = new FakeRemoteParticipant("bob");
    bob.attributes = { [WATCHING_ATTRIBUTE]: "me" };
    room.remoteParticipants.set("bob", bob);
    room.emit("connected");
    expect(sounds.playViewerJoinSound).not.toHaveBeenCalled();
    // ...but their stopping is heard.
    says(room, bob, "");
    expect(sounds.playViewerLeaveSound).toHaveBeenCalledTimes(1);
  });

  it("stops following when unbound", () => {
    const { room, store, unbind } = setup(streaming);
    unbind();
    store.setState({ watchedScreenShare: "me" });
    says(room, room.addRemote("bob"), "me");
    expect(room.localParticipant.setAttributes).not.toHaveBeenCalled();
    expect(heard()).toEqual(quiet);
  });
});

describe("the copies of our stream", () => {
  const watches = (identity: string, watching: string) => ({
    identity, attributes: { [SUBSCRIBES_ATTRIBUTE]: "watched", [WATCHING_ATTRIBUTE]: watching },
  });

  it("counts one per member watching, nothing for those who don't, and every older client", () => {
    expect(streamCopies([watches("bob", "me"), watches("bob-viewer", "me"), watches("carol", ""), watches("dan", "erin")], "me")).toBe(1);
    // A client that doesn't say it receives only what it watches takes every stream.
    expect(streamCopies([watches("bob", "me"), { identity: "old" }, { identity: "phone", attributes: { "flux.decode": "h264" } }], "me")).toBe(3);
    // Native stream publishers receive nothing, and our own pop-out isn't a viewer of ours.
    expect(streamCopies([{ identity: "carol-stream" }, watches("me-viewer", "me")], "me")).toBe(0);
  });
});
