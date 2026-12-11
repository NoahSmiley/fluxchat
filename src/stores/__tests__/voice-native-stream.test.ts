import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeCallE2EE, FakeRemotePublication, FakeRemoteTrack, FakeRoom, installMediaFakes, observedRosters } from "./voice-fakes.js";

/**
 * The desktop app's native stream in a call (src/stores/voice/native-stream.ts): going live from
 * the picker, its key, its codec following the viewers, stopping, and how the webview treats our
 * own `<userId>-stream` and everyone else's.
 */

const mocks = vi.hoisted(() => ({
  getVoiceToken: vi.fn(),
  send: vi.fn(),
  broadcastState: vi.fn(),
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listeners: [] as ((event: { payload: unknown }) => void)[],
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.push(handler);
    return () => {};
  }),
}));
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/lib/ws.js", () => ({ gateway: { send: mocks.send, on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("@/lib/broadcast.js", () => ({ broadcastState: mocks.broadcastState, onCommand: vi.fn(), isPopout: () => false }));
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));
vi.mock("@/lib/e2ee/call.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.call());
vi.mock("@/lib/e2ee/identity.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.identity());
vi.mock("@/lib/e2ee/known-keys.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.knownKeys());
vi.mock("@/lib/e2ee/livekit-keys.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.livekitKeys());
vi.mock("@/lib/sounds.js", () => ({
  playPresenceSound: vi.fn(),
  playMuteSound: vi.fn(),
  playUnmuteSound: vi.fn(),
  playDeafenSound: vi.fn(),
  playUndeafenSound: vi.fn(),
  playStreamStartSound: vi.fn(),
  playStreamEndSound: vi.fn(),
  playWatchStartSound: vi.fn(),
  playWatchStopSound: vi.fn(),
  playViewerJoinSound: vi.fn(),
  playViewerLeaveSound: vi.fn(),
}));
vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => ({ user: { id: "me", username: "Me" } }) } }));
vi.mock("@/stores/music/store.js", () => ({ useMusicStore: { getState: () => ({ attach: vi.fn(), detach: vi.fn(), room: null }) } }));
vi.mock("@/stores/chat/store.js", () => ({
  useChatStore: {
    getState: () => ({
      activeServerId: "srv",
      activeChannelId: "ch1",
      channels: [{ id: "ch1", type: "voice", serverId: "srv", bitrate: 96_000 }],
      selectChannel: vi.fn(),
    }),
  },
}));

import { useVoiceStore } from "@/stores/voice/index.js";
import { uploadCapKbps, useGoLiveStore } from "@/stores/voice/native-stream.js";
import type { CallKeys } from "@/stores/voice/e2ee.js";
import { verifiedFramesOf } from "@/lib/e2ee/verified-frames.js";
import type { NativeStreamCaps, NativeStreamTarget } from "@/stores/voice/native.js";

/** The store loaded (and set up the native stream) with the imports above. */
const stoppedAtStartup = mocks.invoke.mock.calls.some(([c]) => c === "stream_stop");
const initialVoice = useVoiceStore.getState();
const initialGoLive = useGoLiveStore.getState();
const flush = () => new Promise((r) => setTimeout(r, 0));
const calls = (command: string) => mocks.invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);
const commands = () => mocks.invoke.mock.calls.map(([c]) => c);
const emit = (payload: unknown) => mocks.listeners.forEach((listener) => listener({ payload }));

const MACBOOK: NativeStreamTarget = {
  id: "display:1", kind: "display", name: "Built-in Display", appName: null, width: 3456, height: 2234, refreshHz: 120,
};
const EDITOR: NativeStreamTarget = { id: "window:9", kind: "window", name: "main.rs", appName: "Zed", width: 2400, height: 1500, refreshHz: 120 };
const CAPS: NativeStreamCaps[] = [
  { codec: "hevc", maxWidth: 4096, maxHeight: 2304, maxFps: 240, name: "Apple HEVC (HW)" },
  { codec: "h264", maxWidth: 4096, maxHeight: 2304, maxFps: 200, name: "Apple H.264 (HW)" },
];
const KEY = new Uint8Array(32).fill(7);

function screenRoom(): FakeRoom {
  return FakeRoom.created[0];
}

function keys(): CallKeys {
  return (FakeCallE2EE.created[0].options as unknown as { keys: CallKeys }).keys;
}

/** The call's group as its MLS member reports it. */
function group(members: string[], epoch = 0) {
  return keys().setGroup({ epoch, members, liveEpochs: [epoch] });
}

/** The screen room's worker decrypted `track`'s frames from `identity` under the key at `index`. */
function decrypted(identity: string, track: FakeRemoteTrack, index = 0) {
  verifiedFramesOf(screenRoom())!.noteDecrypted(identity, track.mediaStreamID, index);
}

/** A member of the screen room who watches and says what they decode. */
function viewer(identity: string, decodes?: string) {
  const p = screenRoom().addRemote(identity);
  if (decodes !== undefined) p.attributes = { "flux.decode": decodes };
  return p;
}

/** Someone publishing a screen share in the screen room (a member, or a `-stream`). */
function publisher(identity: string, name: string, encrypted = true) {
  const room = screenRoom();
  const p = room.addRemote(identity);
  p.name = name;
  const video = new FakeRemotePublication("screen_share", `TR_${identity}_v`, encrypted);
  const audio = new FakeRemotePublication("screen_share_audio", `TR_${identity}_a`, encrypted);
  p.videoTrackPublications.set(video.trackSid, video);
  p.trackPublications.set(video.trackSid, video);
  p.trackPublications.set(audio.trackSid, audio);
  room.emit("trackPublished", video, p);
  room.emit("trackPublished", audio, p);
  return { participant: p, video, audio };
}

async function join() {
  await useVoiceStore.getState().joinVoiceChannel("ch1");
  await flush();
}

async function goLive(target = MACBOOK) {
  await useVoiceStore.getState().toggleScreenShare();
  await flush();
  useGoLiveStore.getState().setChoice({ ...useGoLiveStore.getState().choice, tab: target.kind, targetId: target.id });
  await useGoLiveStore.getState().goLive();
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  installMediaFakes();
  vi.stubGlobal("Worker", class { terminate = vi.fn(); addEventListener = vi.fn(); });
  FakeRoom.created = [];
  FakeCallE2EE.created = [];
  mocks.getVoiceToken.mockImplementation(async (_channelId: string, options?: { stream?: boolean }) => ({
    token: "voice-t", url: "wss://lk", screenToken: "screen-t", screenUrl: "wss://lk",
    ...(options?.stream && { streamToken: "stream-t" }),
  }));
  mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
    switch (command) {
      case "voice_join": return { identity: "me", name: "Me" };
      case "stream_list_targets": return [MACBOOK, EDITOR];
      case "stream_caps": return CAPS;
      case "stream_thumbnails": return [];
      case "stream_start": {
        const { request } = args as { request: { codec: string } };
        return { identity: "me-stream", codec: request.codec, width: 1670, height: 1080, fps: 60, bitrateKbps: 12_000, audio: true };
      }
      case "stream_set_codec": return (args as { codec: string }).codec;
      default: return undefined;
    }
  });
  useVoiceStore.setState(initialVoice, true);
  useGoLiveStore.setState(initialGoLive, true);
  await flush();
});

afterEach(() => {
  vi.useRealTimers();
  useVoiceStore.getState().leaveVoiceChannel();
});

describe("what the webview decodes", () => {
  it("tells the screen room, so streamers pick a codec it shows", async () => {
    await join();
    await flush();
    // jsdom has no WebRTC: H.264, the floor every client decodes. And it receives only what it watches.
    expect(screenRoom().localParticipant.setAttributes).toHaveBeenCalledWith({ "flux.decode": "h264", "flux.subscribes": "watched" });
  });
});

describe("hidden key holders", () => {
  const roster = (...ids: string[]) => ids.map((userId) => ({ userId, fingerprint: userId[0].repeat(32) }));
  const status = (...ids: string[]) => ({ state: "encrypted", epoch: 3, callCode: "1", roster: roster(...ids) });

  it("warns of a holder the call doesn't show at once, holds it until acknowledged, and never remembers its key", async () => {
    await join();
    observedRosters.length = 0;
    const call = FakeCallE2EE.created[0];
    // bob is in the call (the gateway says so); the ghost holds keys under a fresh id and isn't.
    useVoiceStore.setState((s) => ({ channelParticipants: { ...s.channelParticipants, ch1: [{ userId: "me", username: "Me" }, { userId: "bob", username: "Bob" }] } }));
    call.emit(status("me", "bob", "ghost-1"));
    expect(useVoiceStore.getState().e2eeFlags).toEqual([{ userId: "ghost-1", reason: "hidden" }]);
    await flush();
    // Only an occupant who isn't flagged is remembered as on that device key.
    expect(observedRosters).toEqual([["bob"]]);

    // The ghost blinks out of the group, and another comes under a new id: both stay flagged.
    call.emit(status("me", "bob"));
    call.emit(status("me", "bob", "ghost-2"));
    call.emit(status("me", "bob"));
    expect(useVoiceStore.getState().e2eeFlags.map((f) => f.userId)).toEqual(["ghost-1", "ghost-2"]);
    expect(observedRosters.flat()).not.toContain("ghost-2");

    // Seen: neither is in the group now, so the warning clears.
    useVoiceStore.getState().acknowledgeE2EEFlags();
    expect(useVoiceStore.getState().e2eeFlags).toEqual([]);
  });
});

describe("frame keys for native streams", () => {
  it("installs every member's screen key for them and for their native stream", async () => {
    await join();
    await keys().setRemoteKey("screen", "bob", 3, KEY);

    const provider = (useVoiceStore.getState().screenRoom as unknown as FakeRoom).options.e2ee as { keyProvider: { setKey: ReturnType<typeof vi.fn> } };
    expect(provider.keyProvider.setKey.mock.calls.map(([identity, index]) => [identity, index])).toEqual([["bob", 3], ["bob-stream", 3]]);
    // Pop-outs get both too.
    const [message] = mocks.broadcastState.mock.calls.filter(([m]) => m.type === "screen-keys").map(([m]) => m).slice(-1);
    expect(message.keys.map((k: { identity: string }) => k.identity)).toEqual(["bob", "bob-stream"]);
  });

  it("gives our own screen key to the native stream as <userId>-stream and sends with it", async () => {
    await join();
    keys().setOwnKey("screen", 5, KEY);
    await flush();

    expect(calls("stream_set_key")[0]).toEqual({ identity: "me-stream", index: 5, key: Array.from(KEY) });
    expect(calls("stream_set_send_key_index")).toContainEqual({ index: 5 });
    const order = commands();
    expect(order.indexOf("stream_set_key")).toBeLessThan(order.indexOf("stream_set_send_key_index"));
    // Our voice key never goes there, nor the stream key to voice.
    const streamKeys = calls("stream_set_key").length;
    keys().setOwnKey("voice", 5, KEY);
    await flush();
    expect(calls("stream_set_key")).toHaveLength(streamKeys);
    expect(calls("voice_set_e2ee_key")).toEqual([{ identity: "me", index: 5, key: Array.from(KEY) }]);
    expect(calls("voice_set_send_key_index")).toEqual([{ index: 5 }]);
  });
});

describe("going live", () => {
  it("starts the stream with its own token, after its key, at the codec every viewer decodes", async () => {
    await join();
    keys().setOwnKey("screen", 4, KEY);
    viewer("bob", "hevc,h264");
    viewer("carol", "av1,hevc,h264");
    await goLive();

    expect(mocks.getVoiceToken).toHaveBeenLastCalledWith("ch1", { stream: true });
    const order = commands();
    expect(order.lastIndexOf("stream_set_send_key_index")).toBeLessThan(order.indexOf("stream_start"));
    expect(calls("stream_start")).toEqual([{
      request: { url: "wss://lk", token: "stream-t", expectedIdentity: "me-stream", targetId: "display:1", preset: "1080p60", mode: "motion", codec: "hevc", audio: true, cursor: true },
    }]);
    expect(useVoiceStore.getState().isScreenSharing).toBe(true);
    expect(useGoLiveStore.getState()).toMatchObject({ pickerOpen: false, starting: false, codec: "hevc", live: { target: MACBOOK } });
    // The choice is remembered.
    expect(JSON.parse(localStorage.getItem("flux-go-live")!)).toMatchObject({ targetId: "display:1", resolution: "1080p" });
  });

  it("moves to H.264 when a viewer who can't show HEVC joins, and back when they can", async () => {
    await join();
    viewer("bob", "hevc,h264");
    await goLive();
    vi.useFakeTimers();

    const dave = viewer("dave");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_codec")).toEqual([{ codec: "h264" }]);
    expect(useGoLiveStore.getState().codec).toBe("h264");

    dave.attributes = { "flux.decode": "hevc,h264" };
    screenRoom().emit("participantAttributesChanged", dave.attributes, dave);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_codec")).toEqual([{ codec: "h264" }, { codec: "hevc" }]);

    // Other streamers' publishers never count as viewers.
    publisher("bob-stream", "Bob");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_codec")).toHaveLength(2);
  });

  it("counts a copy for every older client, which takes every stream, as members come and go", async () => {
    mocks.getVoiceToken.mockImplementation(async (_channelId: string, options?: { stream?: boolean }) => ({
      token: "voice-t", url: "wss://lk", screenToken: "screen-t", screenUrl: "wss://lk",
      ...(options?.stream && { streamToken: "stream-t", streamUploadKbps: 24_000 }),
    }));
    await join();
    viewer("bob", "h264");
    await goLive();
    // One copy (bob's): all of it, from the first frame.
    expect(calls("stream_start")[0]).toMatchObject({ request: { uploadCapKbps: 24_000 } });
    vi.useFakeTimers();

    // Two more members, so three copies go out through the upload: 8 Mbps each.
    viewer("carol", "h264");
    const dave = viewer("dave", "h264");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toEqual([{ kbps: 8_000 }]);

    // Another streamer's publisher subscribes to nothing: no copy, no change.
    publisher("bob-stream", "Bob");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toHaveLength(1);

    // Dave leaves: 12 Mbps each.
    screenRoom().remoteParticipants.delete(dave.identity);
    screenRoom().emit("participantDisconnected", dave);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toEqual([{ kbps: 8_000 }, { kbps: 12_000 }]);
  });

  it("counts a copy only for each member who watches, as they start and stop", async () => {
    mocks.getVoiceToken.mockImplementation(async (_channelId: string, options?: { stream?: boolean }) => ({
      token: "voice-t", url: "wss://lk", screenToken: "screen-t", screenUrl: "wss://lk",
      ...(options?.stream && { streamToken: "stream-t", streamUploadKbps: 24_000 }),
    }));
    await join();
    const watcher = (identity: string) => {
      const p = viewer(identity, "h264");
      p.attributes = { ...p.attributes, "flux.subscribes": "watched" };
      return p;
    };
    const bob = watcher("bob");
    const carol = watcher("carol");
    const watches = (p: ReturnType<typeof watcher>, member: string) => {
      p.attributes = { ...p.attributes, "flux.watching": member };
      screenRoom().emit("participantAttributesChanged", { "flux.watching": member }, p);
    };
    await goLive();
    // Nobody watches: the whole budget for the first who does.
    expect(calls("stream_start")[0]).toMatchObject({ request: { uploadCapKbps: 24_000 } });
    vi.useFakeTimers();

    watches(bob, "me");
    // Bob's pop-out takes the video from his window, never a second copy.
    const popout = watcher("bob-viewer");
    watches(popout, "me");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toEqual([]);

    watches(carol, "me");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toEqual([{ kbps: 12_000 }]);

    // Carol watches someone else: one copy again.
    watches(carol, "dave");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls("stream_set_upload_cap")).toEqual([{ kbps: 12_000 }, { kbps: 24_000 }]);
  });

  it("holds a copy to no less than 2 Mbps, and to nothing without a budget", () => {
    expect(uploadCapKbps(24_000, 0)).toBe(24_000);
    expect(uploadCapKbps(24_000, 3)).toBe(8_000);
    expect(uploadCapKbps(24_000, 20)).toBe(2_000);
    expect(uploadCapKbps(undefined, 3)).toBe(0);
    expect(uploadCapKbps(0, 3)).toBe(0);
  });

  it("asks for the encoders each time the picker opens, so a larger display plugged in since counts", async () => {
    await join();
    await useVoiceStore.getState().toggleScreenShare();
    await flush();
    expect(useGoLiveStore.getState().caps).toEqual(CAPS);
    useGoLiveStore.getState().closePicker();

    // A 5K display arrives: the app measures the encoders up to its size.
    const larger: NativeStreamCaps[] = CAPS.map((c) => ({ ...c, maxWidth: 5120, maxHeight: 2880, maxFps: 120 }));
    const fallback = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === "stream_caps" ? larger : fallback(command, args));
    useGoLiveStore.getState().openPicker();
    await flush();
    expect(calls("stream_caps")).toHaveLength(2);
    expect(useGoLiveStore.getState().caps).toEqual(larger);
  });

  it("explains a missing Screen Recording permission", async () => {
    await join();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "voice_join") return { identity: "me", name: "Me" };
      if (command === "stream_list_targets") throw "stream: screen capture permission denied";
      return undefined;
    });
    await useVoiceStore.getState().toggleScreenShare();
    await flush();
    expect(useGoLiveStore.getState()).toMatchObject({ pickerOpen: true, permissionDenied: true, targets: [] });
  });

  it("keeps the picker open with the reason when the stream can't start", async () => {
    await join();
    const fallback = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "stream_start") throw "stream: this computer has no hardware video encoder";
      return fallback(command, args);
    });
    await goLive();
    expect(useGoLiveStore.getState()).toMatchObject({
      pickerOpen: true, starting: false, live: null, startError: "This computer has no hardware video encoder",
    });
    expect(useVoiceStore.getState().isScreenSharing).toBe(false);
  });
});

describe("while live", () => {
  it("shows the engine's state, stats and fallbacks", async () => {
    await join();
    await goLive();
    emit({ type: "streamState", state: "live", error: "Streaming in h264 (hevc was not available)" });
    emit({ type: "streamStats", stats: { state: "live", codec: "h264", width: 1670, height: 1080, encodedFps: 60, bitrateKbps: 11_800 } });
    emit({ type: "streamEncryption", identity: "me-stream", state: "ok" });

    expect(useGoLiveStore.getState()).toMatchObject({
      engineState: "live",
      codec: "h264",
      encryption: "ok",
      notice: { tone: "info", text: "Streaming in H.264 (HEVC was not available)" },
    });
  });

  it("says why when the engine ends the stream", async () => {
    await join();
    await goLive();
    emit({ type: "streamState", state: "stopped", error: "stream: window:9 is gone" });
    await flush();

    expect(useVoiceStore.getState().isScreenSharing).toBe(false);
    expect(useGoLiveStore.getState()).toMatchObject({ live: null, notice: { tone: "error", text: "Your stream stopped: what you shared closed or disconnected." } });
    expect(commands()).toContain("stream_stop");
  });
});

describe("stopping", () => {
  it("stops from the controls", async () => {
    await join();
    await goLive();
    mocks.invoke.mockClear();
    await useVoiceStore.getState().toggleScreenShare();
    expect(commands()).toEqual(["stream_stop"]);
    expect(useVoiceStore.getState().isScreenSharing).toBe(false);
    expect(useGoLiveStore.getState().live).toBeNull();
  });

  it("stops when leaving the call or switching rooms", async () => {
    await join();
    await goLive();
    mocks.invoke.mockClear();
    useVoiceStore.getState().leaveVoiceChannel();
    await flush();
    expect(commands()).toContain("stream_stop");
    expect(useGoLiveStore.getState().live).toBeNull();
  });

  it("stops a stream left running by an earlier page as the app starts", () => {
    expect(stoppedAtStartup).toBe(true);
  });
});

describe("streams in the screen room", () => {
  it("never watches or plays our own native stream, and lists it as ours", async () => {
    await join();
    await group(["me", "bob"]);
    const { participant, video, audio } = publisher("me-stream", "Me");
    // Watching our own shows a local picture: still nothing of the stream is received.
    useVoiceStore.getState().watchScreenShare("me");
    expect(video.setSubscribed).not.toHaveBeenCalledWith(true);
    expect(audio.setSubscribed).not.toHaveBeenCalledWith(true);
    expect([video.isDesired, audio.isDesired]).toEqual([false, false]);

    // Subscribed anyway (it raced the unsubscribe): not played.
    const track = new FakeRemoteTrack("audio");
    screenRoom().emit("trackSubscribed", track, audio, participant);
    decrypted("me-stream", track);
    expect(track.attach).not.toHaveBeenCalled();

    expect(useVoiceStore.getState().screenSharers).toEqual([{ participantId: "me", identity: "me-stream", username: "Me" }]);
  });

  it("joins the screen room subscribing to nothing", async () => {
    await join();
    expect(screenRoom().connect).toHaveBeenCalledWith("wss://lk", "screen-t", { autoSubscribe: false });
  });

  it("receives nothing of a stream that starts until Watch, then its video and audio and nothing else", async () => {
    await join();
    await group(["me", "bob", "carol"]);
    const bob = publisher("bob-stream", "Bob");
    const carol = publisher("carol-stream", "Carol");
    const subscribed = () => [bob.video, bob.audio, carol.video, carol.audio].map((p) => p.isDesired);
    expect(useVoiceStore.getState().screenSharers.map((s) => s.participantId)).toEqual(["bob", "carol"]);
    expect(subscribed()).toEqual([false, false, false, false]);
    expect(bob.video.setSubscribed).not.toHaveBeenCalled();

    useVoiceStore.getState().watchScreenShare("bob");
    expect(subscribed()).toEqual([true, true, false, false]);

    // Watching another stream ends the first.
    useVoiceStore.getState().watchScreenShare("carol");
    expect(subscribed()).toEqual([false, false, true, true]);

    // In its own window: the pop-out takes the video, this window only the sound.
    useVoiceStore.getState().setStreamPoppedOut(true);
    expect(subscribed()).toEqual([false, false, false, true]);
    useVoiceStore.getState().setStreamPoppedOut(false);
    expect(subscribed()).toEqual([false, false, true, true]);

    // Stop watching: nothing again.
    useVoiceStore.getState().stopWatchingScreenShare();
    expect(subscribed()).toEqual([false, false, false, false]);
  });

  it("lets go at once of a stream the server sends anyway, and picks up a watched stream's audio published later", async () => {
    await join();
    await group(["me", "bob"]);
    const room = screenRoom();
    const p = room.addRemote("bob-stream");
    const video = new FakeRemotePublication("screen_share", "TR_v", true);
    p.videoTrackPublications.set(video.trackSid, video);
    p.trackPublications.set(video.trackSid, video);
    room.emit("trackPublished", video, p);

    const track = new FakeRemoteTrack("audio");
    const stray = new FakeRemotePublication("screen_share_audio", "TR_a", true);
    stray.isDesired = true;
    room.emit("trackSubscribed", track, stray, p);
    expect(stray.setSubscribed).toHaveBeenCalledWith(false);
    expect(track.attach).not.toHaveBeenCalled();

    useVoiceStore.getState().watchScreenShare("bob");
    const audio = new FakeRemotePublication("screen_share_audio", "TR_a2", true);
    p.trackPublications.set(audio.trackSid, audio);
    room.emit("trackPublished", audio, p);
    expect([video.isDesired, audio.isDesired]).toEqual([true, true]);
  });

  it("stops receiving when the watched stream ends, or the call does", async () => {
    await join();
    await group(["me", "bob"]);
    const bob = publisher("bob-stream", "Bob");
    useVoiceStore.getState().watchScreenShare("bob");
    expect(bob.video.isDesired).toBe(true);
    bob.participant.videoTrackPublications.clear();
    screenRoom().emit("trackUnpublished", bob.video, bob.participant);
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();
    expect(bob.audio.isDesired).toBe(false);

    useVoiceStore.getState().leaveVoiceChannel();
    expect(useVoiceStore.getState()).toMatchObject({ watchedScreenShare: null, screenSharers: [], streamViewers: {} });
  });

  it("lists another member's native stream as that member", async () => {
    await join();
    await group(["me", "bob"]);
    publisher("bob-stream", "Bob");
    expect(useVoiceStore.getState().screenSharers).toEqual([{ participantId: "bob", identity: "bob-stream", username: "Bob" }]);
    // Announced, not watched.
    expect(useVoiceStore.getState().watchedScreenShare).toBeNull();
  });

  it("neither lists nor plays a stream the server says is unencrypted", async () => {
    await join();
    await group(["me", "bob"]);
    const { participant, audio } = publisher("bob-stream", "Bob", false);
    const track = new FakeRemoteTrack("audio");
    screenRoom().emit("trackSubscribed", track, audio, participant);
    expect(track.attach).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().screenSharers).toEqual([]);
  });

  it("plays screen share video and audio with no jitter buffer target", async () => {
    await join();
    await group(["me", "bob"]);
    const { participant, video, audio } = publisher("bob-stream", "Bob");
    useVoiceStore.getState().watchScreenShare("bob");
    const videoTrack = new FakeRemoteTrack("video");
    const audioTrack = new FakeRemoteTrack("audio");
    screenRoom().emit("trackSubscribed", videoTrack, video, participant);
    screenRoom().emit("trackSubscribed", audioTrack, audio, participant);
    expect(videoTrack.receiver.jitterBufferTarget).toBe(0);
    // Screen audio plays once its frames decrypt, and only then gets its playout hint.
    expect(audioTrack.attach).not.toHaveBeenCalled();
    decrypted("bob-stream", audioTrack);
    expect(audioTrack.receiver.jitterBufferTarget).toBe(0);
    expect(audioTrack.attach).toHaveBeenCalled();
  });

  it("plays screen share audio only from a member, decrypted under a live epoch's key", async () => {
    await join();
    // A change going round: 4 executed, 5 entered.
    await keys().setGroup({ epoch: 5, members: ["me", "bob"], liveEpochs: [4, 5] });
    const bob = publisher("bob-stream", "Bob");
    useVoiceStore.getState().watchScreenShare("bob");
    const bobAudio = new FakeRemoteTrack("audio");
    screenRoom().emit("trackSubscribed", bobAudio, bob.audio, bob.participant);
    // Decrypted, but under a key that isn't live: not played.
    decrypted("bob-stream", bobAudio, 3);
    expect(bobAudio.attach).not.toHaveBeenCalled();
    // The executed epoch's key counts while the change goes round...
    decrypted("bob-stream", bobAudio, 4);
    expect(bobAudio.attach).toHaveBeenCalledTimes(1);
    // ...and not once it retires: the audio stops until bob's frames come under 5.
    await group(["me", "bob"], 5);
    expect(bobAudio.element.pause).toHaveBeenCalled();
    decrypted("bob-stream", bobAudio, 5);
    expect(bobAudio.attach).toHaveBeenCalledTimes(2);

    // Someone who isn't in the group (eve left, and came back with an old token): never played
    // nor listed, whatever decrypts.
    const eve = publisher("eve", "Eve");
    const eveAudio = new FakeRemoteTrack("audio");
    screenRoom().emit("trackSubscribed", eveAudio, eve.audio, eve.participant);
    decrypted("eve", eveAudio, 5);
    expect(eveAudio.attach).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().screenSharers.map((s) => s.participantId)).toEqual(["bob"]);
    // A viewer identity never speaks for a member.
    const viewerAudio = new FakeRemoteTrack("audio");
    const popout = publisher("bob-viewer", "Bob");
    screenRoom().emit("trackSubscribed", viewerAudio, popout.audio, popout.participant);
    decrypted("bob-viewer", viewerAudio, 5);
    expect(viewerAudio.attach).not.toHaveBeenCalled();

    // bob leaves the group: his audio stops, he is no longer listed, and his keys are destroyed.
    const playing = bobAudio.element;
    await group(["me"], 6);
    expect(playing.pause).toHaveBeenCalled();
    expect(useVoiceStore.getState().screenSharers).toEqual([]);
    const provider = (screenRoom().options.e2ee as { keyProvider: { retain: ReturnType<typeof vi.fn> } }).keyProvider;
    expect(provider.retain).toHaveBeenLastCalledWith([6], ["me", "me-stream"]);
    // And the engine plays only the group's members.
    expect(calls("voice_set_e2ee_group").slice(-1)).toEqual([{ group: { epoch: 6, members: ["me"], liveEpochs: [6] } }]);
  });

  it("tells pop-outs the group with the keys, and drops our own key and the group on a reset", async () => {
    await join();
    await group(["me", "bob"], 2);
    await keys().setRemoteKey("screen", "bob", 2, KEY);
    const last = () => mocks.broadcastState.mock.calls.filter(([m]) => m.type === "screen-keys").map(([m]) => m).slice(-1)[0];
    expect(last().group).toEqual({ epoch: 2, members: ["me", "bob"], liveEpochs: [2] });
    keys().setOwnKey("screen", 2, KEY);
    await flush();
    expect(keys().ownScreenKey()).not.toBeNull();

    mocks.invoke.mockClear();
    await keys().dropOwnKey();
    await keys().setGroup(null);
    expect(commands()).toEqual(expect.arrayContaining(["voice_clear_send_key", "stream_clear_send_key", "voice_set_e2ee_group"]));
    expect(calls("voice_set_e2ee_group")).toEqual([{ group: null }]);
    // A stream started now waits for the next key rather than send with the old one.
    expect(keys().ownScreenKey()).toBeNull();
    expect(last().group).toBeNull();
    expect(last().keys.map((k: { identity: string }) => k.identity)).toEqual(["bob", "bob-stream"]);
  });
});
