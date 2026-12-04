import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  FakeAudioContext, FakeCallE2EE, FakeGain, FakeNode, FakeRoom, installMediaFakes, routesTo, trackIntervals,
} from "./voice-fakes.js";

const mocks = vi.hoisted(() => ({
  getVoiceToken: vi.fn(),
  send: vi.fn((_event: { type: string; channelId?: string; action?: string; e2ee?: number }) => {}),
  gatewayHandlers: [] as ((event: { type: string; channelId?: string }) => void)[],
  connectHandlers: [] as (() => void)[],
  playPresenceSound: vi.fn(),
  leaveSession: vi.fn(),
  selectChannel: vi.fn(),
  vadNew: vi.fn(),
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    send: mocks.send,
    on: (handler: (event: { type: string }) => void) => mocks.gatewayHandlers.push(handler),
    onConnect: (handler: () => void) => mocks.connectHandlers.push(handler),
  },
}));
vi.mock("@/lib/broadcast.js", () => ({ broadcastState: vi.fn(), onCommand: vi.fn(), isPopout: () => true }));
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));
vi.mock("@/lib/e2ee/call.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.call());
vi.mock("@/lib/e2ee/identity.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.identity());
vi.mock("@/lib/e2ee/known-keys.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.knownKeys());
vi.mock("@/lib/e2ee/livekit-keys.js", async () => (await import("./voice-fakes.js")).fakeE2EEModules.livekitKeys());
vi.mock("@/lib/sounds.js", () => ({
  playPresenceSound: mocks.playPresenceSound,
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
vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => ({ user: { id: "me" } }) } }));
vi.mock("@/stores/spotify/store.js", () => ({ useSpotifyStore: { getState: () => ({ leaveSession: mocks.leaveSession }) } }));
vi.mock("@/stores/chat/store.js", () => ({
  useChatStore: {
    getState: () => ({
      activeServerId: "srv",
      activeChannelId: "ch1",
      channels: [
        { id: "ch1", type: "voice", serverId: "srv", bitrate: 96_000 },
        { id: "ch2", type: "voice", serverId: "srv", bitrate: null },
        { id: "text", type: "text", serverId: "srv" },
      ],
      selectChannel: mocks.selectChannel,
    }),
  },
}));
vi.mock("@ricky0123/vad-web", () => ({ MicVAD: { new: mocks.vadNew } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";

const initialState = useVoiceStore.getState();

class FakeWorker {
  static created: FakeWorker[] = [];
  terminate = vi.fn();
  constructor() {
    FakeWorker.created.push(this);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const join = (channelId = "ch1") => useVoiceStore.getState().joinVoiceChannel(channelId);
const voiceStateUpdates = () => mocks.send.mock.calls
  .map(([event]) => event)
  .filter((event) => event.type === "voice_state_update")
  .map((event) => `${event.action}:${event.channelId}`);

/** The playback graph's master gain: the node feeding the remote-audio context's destination. */
function masterGain(): FakeGain {
  const ctx = FakeAudioContext.created[0];
  const [element] = ctx.sources;
  let node: FakeNode = element;
  while (![...node.outputs].includes(ctx.destination)) node = [...node.outputs][0];
  return node as FakeGain;
}

let intervals: ReturnType<typeof trackIntervals>;

beforeEach(() => {
  vi.clearAllMocks();
  installMediaFakes();
  intervals = trackIntervals();
  FakeRoom.created = [];
  FakeRoom.onCreate = null;
  FakeWorker.created = [];
  FakeCallE2EE.created = [];
  vi.stubGlobal("Worker", FakeWorker);
  mocks.getVoiceToken.mockResolvedValue({ token: "t", url: "wss://lk", screenToken: null, screenUrl: null });
  mocks.vadNew.mockImplementation(async () => ({ destroy: vi.fn(async () => {}), setOptions: vi.fn() }));
  useKeybindsStore.getState().clearKeybind("push-to-talk");
  useVoiceStore.setState(initialState, true);
});

afterEach(() => {
  useVoiceStore.getState().leaveVoiceChannel();
  vi.unstubAllGlobals();
});

describe("joining", () => {
  it("connects, publishes the mic, announces the channel and plays the join cue", async () => {
    await join();
    const room = FakeRoom.created[0];

    expect(room.connect).toHaveBeenCalledWith("wss://lk", "t");
    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(room.options).toMatchObject({ publishDefaults: { audioPreset: { maxBitrate: 96_000 } } });
    const state = useVoiceStore.getState();
    expect(state.room).toBe(room);
    expect(state.connectedChannelId).toBe("ch1");
    expect(state.connecting).toBe(false);
    expect(state.participants.map((p) => p.userId)).toEqual(["me"]);
    expect(state.channelParticipants.ch1).toEqual([{ userId: "me", username: "Me" }]);
    expect(voiceStateUpdates()).toEqual(["join:ch1"]);
    expect(mocks.playPresenceSound).toHaveBeenCalledWith("join", undefined);
  });

  it("starts muted when push-to-talk is bound", async () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    await join();

    expect(useVoiceStore.getState().isMuted).toBe(true);
    expect(FakeRoom.created[0].localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
  });

  it("disconnects the room when the mic cannot be opened", async () => {
    FakeRoom.onCreate = (room) => { room.localParticipant.micError = new Error("Permission denied"); };
    await join();
    const room = FakeRoom.created[0];

    expect(room.disconnect).toHaveBeenCalled();
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, room: null, connecting: false, connectionError: "Permission denied" });
    expect(voiceStateUpdates()).toEqual([]);
    expect(FakeAudioContext.created.every((ctx) => ctx.state === "closed")).toBe(true);
    expect(intervals.live()).toBe(0);
  });

  it("drops the previous room when switching and moves the announcement", async () => {
    await join("ch1");
    await join("ch2");
    const [first, second] = FakeRoom.created;

    expect(first.disconnect).toHaveBeenCalled();
    expect(first.listenerCount()).toBe(0);
    expect(second.disconnect).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().connectedChannelId).toBe("ch2");
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1", "join:ch2"]);
    expect(useVoiceStore.getState().channelParticipants.ch1).toEqual([]);
  });

  it("leaves the previous channel when a switch fails", async () => {
    await join("ch1");
    mocks.getVoiceToken.mockRejectedValueOnce(new Error("Forbidden"));
    await join("ch2");

    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, connectionError: "Forbidden" });
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1"]);
  });

  it("abandons a join that is left while the token is in flight", async () => {
    const token = deferred<object>();
    mocks.getVoiceToken.mockReturnValue(token.promise);
    const joining = join();
    useVoiceStore.getState().leaveVoiceChannel();
    token.resolve({ token: "t", url: "wss://lk", screenToken: null, screenUrl: null });
    await joining;

    expect(FakeRoom.created).toHaveLength(0);
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, connecting: false });
    expect(voiceStateUpdates()).toEqual([]);
  });

  it("disconnects a room that is superseded while connecting", async () => {
    const connected = deferred<void>();
    FakeRoom.onCreate = (room) => {
      if (FakeRoom.created.length === 1) room.connect.mockReturnValue(connected.promise);
    };
    const first = join("ch1");
    await vi.waitFor(() => expect(FakeRoom.created).toHaveLength(1));
    await join("ch2");
    connected.resolve();
    await first;

    expect(FakeRoom.created[0].disconnect).toHaveBeenCalled();
    expect(useVoiceStore.getState().connectedChannelId).toBe("ch2");
    expect(voiceStateUpdates()).toEqual(["join:ch2"]);
  });
});

describe("leaving", () => {
  it("tears down everything the session started", async () => {
    await join();
    const room = FakeRoom.created[0];
    const remote = room.addRemote("bob");
    const remoteTrack = room.subscribe(remote, "TR_bob");
    await vi.waitFor(() => expect(mocks.vadNew).toHaveBeenCalled());
    const vad = await mocks.vadNew.mock.results[0].value;
    const vadClone = room.localParticipant.micTrack.mediaStreamTrack.clones[0];

    useVoiceStore.getState().leaveVoiceChannel();
    await flush();

    expect(room.listenerCount()).toBe(0);
    expect(room.disconnect).toHaveBeenCalled();
    expect(room.localParticipant.micTrack.stop).toHaveBeenCalled();
    expect(remoteTrack.detach).toHaveBeenCalledWith(remoteTrack.element);
    expect(remoteTrack.element.pause).toHaveBeenCalled();
    expect(vad.destroy).toHaveBeenCalled();
    expect(vadClone.stop).toHaveBeenCalled();
    expect(FakeAudioContext.created.length).toBeGreaterThanOrEqual(2);
    expect(FakeAudioContext.created.every((ctx) => ctx.state === "closed")).toBe(true);
    expect(intervals.live()).toBe(0);
    expect(mocks.leaveSession).toHaveBeenCalled();
    expect(mocks.playPresenceSound).toHaveBeenLastCalledWith("leave", undefined);
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1"]);
    expect(useVoiceStore.getState()).toMatchObject({ room: null, connectedChannelId: null, participants: [] });
    expect(useVoiceStore.getState().channelParticipants.ch1).toEqual([]);
  });

  it("treats a server or network disconnect as leaving, without the leave cue", async () => {
    await join();
    mocks.playPresenceSound.mockClear();
    FakeRoom.created[0].emit("disconnected");

    expect(useVoiceStore.getState().connectedChannelId).toBeNull();
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1"]);
    expect(mocks.playPresenceSound).not.toHaveBeenCalled();
    expect(intervals.live()).toBe(0);
  });

  it("encrypts the voice room and terminates its worker once the room has disconnected", async () => {
    await join();
    expect(FakeRoom.created[0].setE2EEEnabled).toHaveBeenCalledWith(true);
    expect(FakeRoom.created[0].options.e2ee).toBeDefined();
    expect(FakeWorker.created).toHaveLength(1);

    useVoiceStore.getState().leaveVoiceChannel();
    await flush();

    expect(FakeWorker.created[0].terminate).toHaveBeenCalled();
  });
});

describe("encryption", () => {
  const gatewayEvent = (event: { type: string; channelId?: string; epoch?: number; participants?: { userId: string; username: string }[] }) =>
    mocks.gatewayHandlers.forEach((handler) => handler(event));

  it("joins the call's group after telling the gateway it speaks the protocol", async () => {
    await join();
    await flush();

    expect(mocks.send).toHaveBeenCalledWith({ type: "voice_state_update", channelId: "ch1", action: "join", e2ee: 1 });
    expect(FakeCallE2EE.created).toHaveLength(1);
    expect(FakeCallE2EE.created[0].options).toMatchObject({ channelId: "ch1", selfUserId: "me" });
    expect(useVoiceStore.getState().e2ee?.state).toBe("securing");
  });

  it("hands the gateway's e2ee events to the call", async () => {
    await join();
    await flush();
    gatewayEvent({ type: "e2ee_execute", channelId: "ch1", epoch: 3 });
    gatewayEvent({ type: "voice_state", channelId: "ch1", participants: [{ userId: "me", username: "Me" }] });

    expect(FakeCallE2EE.created[0].handled).toEqual([{ type: "e2ee_execute", channelId: "ch1", epoch: 3 }]);
  });

  it("rejoins the group as a newcomer after a gateway reconnect", async () => {
    await join();
    await flush();
    mocks.connectHandlers.forEach((handler) => handler());
    await flush();

    expect(voiceStateUpdates()).toEqual(["join:ch1", "join:ch1"]);
    expect(mocks.send).toHaveBeenLastCalledWith({ type: "voice_state_update", channelId: "ch1", action: "join", e2ee: 1 });
    expect(FakeCallE2EE.created).toHaveLength(2);
    expect(FakeCallE2EE.created[0].disposed).toBe(true);
  });

  it("drops the call's encryption on leaving", async () => {
    await join();
    await flush();
    useVoiceStore.getState().leaveVoiceChannel();

    expect(FakeCallE2EE.created[0].disposed).toBe(true);
    expect(useVoiceStore.getState().e2ee).toBeNull();
  });
});

describe("remote audio", () => {
  it("plays a participant's mic and screen-share audio side by side", async () => {
    await join();
    const room = FakeRoom.created[0];
    const bob = room.addRemote("bob");
    const mic = room.subscribe(bob, "TR_mic");
    const screen = room.subscribe(bob, "TR_screen");
    const ctx = FakeAudioContext.created[0];
    const [micSource, screenSource] = ctx.sources;

    expect(routesTo(micSource, ctx.destination)).toBe(true);
    expect(routesTo(screenSource, ctx.destination)).toBe(true);

    room.emit("trackUnsubscribed", screen, { trackSid: "TR_screen" }, bob);
    expect(screen.detach).toHaveBeenCalled();
    expect(mic.detach).not.toHaveBeenCalled();
    expect(routesTo(micSource, ctx.destination)).toBe(true);
  });

  it("applies saved participant volumes to newly subscribed tracks", async () => {
    await join();
    useVoiceStore.getState().setParticipantVolume("bob", 1.5);
    const room = FakeRoom.created[0];
    room.subscribe(room.addRemote("bob"), "TR_bob");
    const [source] = FakeAudioContext.created[0].sources;

    expect(([...source.outputs][0] as FakeGain).gain.value).toBe(1.5);
  });
});

describe("deafen", () => {
  beforeEach(async () => {
    await join();
    const room = FakeRoom.created[0];
    room.subscribe(room.addRemote("bob"), "TR_bob");
  });

  it("silences remote audio and mutes the mic, then restores both", () => {
    const { toggleDeafen } = useVoiceStore.getState();
    toggleDeafen();
    expect(masterGain().gain.value).toBe(0);
    expect(useVoiceStore.getState()).toMatchObject({ isDeafened: true, isMuted: true });

    toggleDeafen();
    expect(masterGain().gain.value).toBe(1);
    expect(useVoiceStore.getState()).toMatchObject({ isDeafened: false, isMuted: false });
  });

  it("keeps a user muted who was muted before deafening", () => {
    const { toggleMute, toggleDeafen } = useVoiceStore.getState();
    toggleMute();
    toggleDeafen();
    toggleDeafen();
    expect(useVoiceStore.getState().isMuted).toBe(true);
  });

  it("stays muted under push-to-talk", () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    const { toggleDeafen } = useVoiceStore.getState();
    toggleDeafen();
    toggleDeafen();
    expect(useVoiceStore.getState().isMuted).toBe(true);
  });

  it("follows speaker volume changes except while deafened", () => {
    const { updateAudioSetting, toggleDeafen } = useVoiceStore.getState();
    updateAudioSetting("speakerVolume", 0.5);
    expect(masterGain().gain.value).toBe(0.5);
    toggleDeafen();
    updateAudioSetting("speakerVolume", 0.8);
    expect(masterGain().gain.value).toBe(0);
  });
});

describe("bitrate", () => {
  it("caps the mic sender at a new channel bitrate", async () => {
    await join();
    useVoiceStore.getState().applyBitrate(64_000);
    expect(FakeRoom.created[0].localParticipant.micTrack.sender.encodings[0].maxBitrate).toBe(64_000);
  });
});
