import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeAudioContext, FakeCallE2EE, FakeGain, FakeRoom, installMediaFakes } from "./voice-fakes.js";

const mocks = vi.hoisted(() => ({
  getVoiceToken: vi.fn(),
  send: vi.fn((_event: { type: string; channelId?: string; action?: string }) => {}),
  gatewayHandlers: [] as ((event: object) => void)[],
  connectHandlers: [] as (() => void)[],
  playPresenceSound: vi.fn(),
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listeners: [] as ((event: { payload: unknown }) => void)[],
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  // A channel a page hands a command; a test delivers a message by calling its `onmessage`.
  Channel: class {
    onmessage: (message: unknown) => void = () => {};
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.push(handler);
    return () => {};
  }),
}));
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/lib/ws.js", () => ({
  gateway: {
    send: mocks.send,
    on: (handler: (event: object) => void) => mocks.gatewayHandlers.push(handler),
    onConnect: (handler: () => void) => mocks.connectHandlers.push(handler),
  },
}));
vi.mock("@/lib/broadcast.js", () => ({ broadcastState: vi.fn(), onCommand: vi.fn(), isPopout: () => false }));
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
vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => ({ user: { id: "me", username: "Me" } }) } }));
vi.mock("@/stores/music/store.js", () => ({ useMusicStore: { getState: () => ({ attach: vi.fn(), detach: vi.fn(), room: null }) } }));
vi.mock("@/stores/chat/store.js", () => ({
  useChatStore: {
    getState: () => ({
      activeServerId: "srv",
      activeChannelId: "ch1",
      channels: [{ id: "ch1", type: "voice", serverId: "srv", bitrate: 96_000 }, { id: "ch2", type: "voice", serverId: "srv", bitrate: null }],
      selectChannel: vi.fn(),
    }),
  },
}));

import { audioContext } from "@/lib/audioContext.js";
import { verifiedFramesOf } from "@/lib/e2ee/verified-frames.js";
import { resetAudioOutput } from "@/lib/audioOutput.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore } from "@/stores/voice/native.js";
import { pushToTalkKey, useKeybindsStore } from "@/stores/keybinds.js";
import { playMuteSound, playUnmuteSound } from "@/lib/sounds.js";
import { listenForKeybinds } from "@/hooks/useKeybindListener.js";

class FakeWorker {
  static created: FakeWorker[] = [];
  terminate = vi.fn();
  addEventListener = vi.fn();
  constructor() {
    FakeWorker.created.push(this);
  }
}

const initialState = useVoiceStore.getState();
const flush = () => new Promise((r) => setTimeout(r, 0));
const calls = (command: string) => mocks.invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);
const emit = (payload: unknown) => mocks.listeners.forEach((listener) => listener({ payload }));
const voiceStateUpdates = () => mocks.send.mock.calls
  .map(([event]) => event)
  .filter((event) => event.type === "voice_state_update")
  .map((event) => `${event.action}:${event.channelId}`);


const participants = (bob: { muted?: boolean; deafened?: boolean } = {}) => ({
  type: "participants",
  participants: [
    { identity: "me", name: "Me", isLocal: true, muted: false, deafened: false },
    { identity: "bob", name: "Bob", isLocal: false, muted: bob.muted ?? false, deafened: bob.deafened ?? false },
  ],
});

function leaveAndReset() {
  useVoiceStore.getState().leaveVoiceChannel();
}

async function join(channelId = "ch1") {
  await useVoiceStore.getState().joinVoiceChannel(channelId);
  await flush();
}

beforeEach(async () => {
  vi.clearAllMocks();
  installMediaFakes();
  vi.stubGlobal("Worker", FakeWorker);
  FakeWorker.created = [];
  FakeRoom.created = [];
  FakeRoom.onCreate = null;
  FakeCallE2EE.created = [];
  useKeybindsStore.getState().clearKeybind("push-to-talk");
  mocks.getVoiceToken.mockResolvedValue({ token: "voice-t", url: "wss://lk", screenToken: "screen-t", screenUrl: "wss://lk" });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "voice_join") return { identity: "me", name: "Me" };
    return undefined;
  });
  useVoiceStore.setState(initialState, true);
  // The store registers its native event listener when it loads.
  await flush();
});

afterEach(() => {
  useVoiceStore.getState().leaveVoiceChannel();
});

describe("native voice in the desktop app", () => {
  it("joins voice in the engine and only the screen room in the webview", async () => {
    await join();

    const [config] = calls("voice_configure").slice(-1);
    expect(config).toMatchObject({ settings: { noiseSuppression: true, echoCancellation: true } });
    expect(calls("voice_join")).toEqual([{
      request: { url: "wss://lk", token: "voice-t", expectedIdentity: "me", bitrate: 96_000, dtx: false, muted: false, deafened: false, volumes: {} },
    }]);
    // The webview carries no voice: its only room is the screen room.
    expect(FakeRoom.created).toHaveLength(1);
    const [screenRoom] = FakeRoom.created;
    expect(screenRoom.connect).toHaveBeenCalledWith("wss://lk", "screen-t", { autoSubscribe: false });
    expect(useVoiceStore.getState()).toMatchObject({
      screenRoom,
      connectedChannelId: "ch1",
      localIdentity: "me",
      connecting: false,
    });
    expect(useVoiceStore.getState().channelParticipants.ch1).toEqual([{ userId: "me", username: "Me" }]);
    expect(mocks.playPresenceSound).toHaveBeenCalledWith("join", undefined);
  });

  it("is in the call once the engine is, the screen room connecting alongside", async () => {
    let connected!: () => void;
    FakeRoom.onCreate = (room) => {
      room.connect = vi.fn(() => new Promise<void>((resolve) => { connected = resolve; }));
    };
    let joined!: (value: unknown) => void;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "voice_join") return new Promise((resolve) => { joined = resolve; });
      return undefined;
    });
    const joining = useVoiceStore.getState().joinVoiceChannel("ch1");

    // The screen room starts while the engine is still joining.
    await vi.waitFor(() => expect(calls("voice_join")).toHaveLength(1));
    const [screenRoom] = FakeRoom.created;
    expect(screenRoom.connect).toHaveBeenCalledWith("wss://lk", "screen-t", { autoSubscribe: false });

    // The engine is in: so is the call, the screen room still on its way.
    joined({ identity: "me", name: "Me" });
    await joining;
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: "ch1", connecting: false, screenRoom: null });
    expect(mocks.playPresenceSound).toHaveBeenCalledWith("join", undefined);

    // Someone already sharing shows once the room is in: a member of the call's group.
    verifiedFramesOf(screenRoom)!.setGroup({ epoch: 0, members: ["me", "bob"], liveEpochs: [0] });
    screenRoom.addRemote("bob").videoTrackPublications.set("TV", { source: "screen_share", isEncrypted: true });
    connected();
    await flush();
    expect(useVoiceStore.getState().screenRoom).toBe(screenRoom);
    expect(useVoiceStore.getState().screenSharers.map((s) => s.participantId)).toEqual(["bob"]);
  });

  it("joins only as the signed-in user, and leaves if the engine was connected as anyone else", async () => {
    mocks.invoke.mockImplementation(async (command: string) => (command === "voice_join" ? { identity: "mallory", name: "Mallory" } : undefined));
    await join();
    // The engine was told who we must be; it said otherwise, so the call is off.
    expect(calls("voice_join")[0]).toMatchObject({ request: { expectedIdentity: "me" } });
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, localIdentity: null });
    expect(useVoiceStore.getState().connectionError).toMatch(/mallory/);
    expect(calls("voice_leave").length).toBeGreaterThan(0);
    // No call encryption under someone else's id.
    expect(FakeCallE2EE.created).toHaveLength(0);
  });

  it("disconnects the screen room if it is anyone but us, at connect or after a reconnect", async () => {
    FakeRoom.onCreate = (room) => {
      room.localParticipant.identity = "mallory";
    };
    await join();
    const [wrong] = FakeRoom.created;
    expect(wrong.disconnect).toHaveBeenCalled();
    expect(useVoiceStore.getState().screenRoom).toBeNull();
    leaveAndReset();

    FakeRoom.onCreate = null;
    await join();
    const room = FakeRoom.created[1];
    expect(useVoiceStore.getState().screenRoom).toBe(room);
    expect(room.disconnect).not.toHaveBeenCalled();
    // LiveKit hands a reconnecting client whatever identity the server says.
    room.localParticipant.identity = "mallory";
    room.emit("reconnected");
    expect(room.disconnect).toHaveBeenCalled();
  });

  it("hands the screen room the app's one AudioContext, so livekit-client makes none", async () => {
    await join();
    const room = FakeRoom.created[0];
    room.subscribe(room.addRemote("bob-stream"), "TR_bob_audio");

    expect(FakeAudioContext.created).toHaveLength(1);
    expect(room.options.webAudioMix).toEqual({ audioContext: FakeAudioContext.created[0] });
  });

  it("takes participants and speaking indicators from the engine, without ghosts", async () => {
    await join();
    // Someone sharing their screen is in the screen room too; that must not add a tile.
    FakeRoom.created[0].addRemote("bob");
    emit({ type: "mic", transmitting: true, serverMuted: false, serverDeafened: false });
    emit(participants({ muted: true }));

    expect(useVoiceStore.getState().participants).toEqual([
      { userId: "me", username: "Me", isMuted: false, isDeafened: false, moderated: false },
      { userId: "bob", username: "Bob", isMuted: true, isDeafened: false, moderated: false },
    ]);

    emit({ type: "speaking", identities: ["me", "bob"] });
    const state = useVoiceStore.getState();
    expect([...state.speakingUserIds].sort()).toEqual(["bob", "me"]);
    expect(state.lastSpokeAt).toBeGreaterThan(0);
  });

  it("marks someone whose audio can't be decrypted until their frames decrypt again", async () => {
    await join();
    const unreadable = () => [...useVoiceStore.getState().e2eeUnreadable];
    emit({ type: "encryption", identity: "bob", isLocal: false, state: "missingKey" });
    emit({ type: "encryption", identity: "me", isLocal: true, state: "missingKey" });
    expect(unreadable()).toEqual(["bob"]);
    emit({ type: "encryption", identity: "bob", isLocal: false, state: "keyRatcheted" });
    expect(unreadable()).toEqual([]);
  });

  it("drives mute, deafen and per-user volume through the engine", async () => {
    await join();
    emit(participants());
    const { toggleMute, toggleDeafen, setParticipantVolume } = useVoiceStore.getState();

    toggleMute();
    await vi.waitFor(() => expect(calls("voice_set_muted")).toEqual([{ muted: true }]));
    expect(useVoiceStore.getState().participants[0]).toMatchObject({ userId: "me", isMuted: true });

    toggleMute();
    toggleDeafen();
    await vi.waitFor(() => expect(calls("voice_set_deafened")).toEqual([{ deafened: true }]));
    expect(useVoiceStore.getState()).toMatchObject({ isDeafened: true, isMuted: true });

    setParticipantVolume("bob", 1.5);
    await vi.waitFor(() => expect(calls("voice_set_participant_volume")).toEqual([{ identity: "bob", volume: 1.5 }]));
  });

  it("leaves the engine and the screen room", async () => {
    await join();
    useVoiceStore.getState().leaveVoiceChannel();

    await vi.waitFor(() => expect(calls("voice_leave")).toHaveLength(1));
    expect(FakeRoom.created[0].disconnect).toHaveBeenCalled();
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, localIdentity: null, participants: [] });
    expect(mocks.playPresenceSound).toHaveBeenLastCalledWith("leave", undefined);
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1"]);
    // The app's AudioContext outlives the call: leaving lets it sleep, never closes it.
    expect(FakeAudioContext.created).toHaveLength(1);
    expect(FakeAudioContext.created[0].close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(FakeWorker.created[0].terminate).toHaveBeenCalled());
  });

  it("treats the engine losing the call as leaving, without the leave cue", async () => {
    await join();
    mocks.playPresenceSound.mockClear();
    emit({ type: "connection", state: "disconnected", error: "ServerShutdown" });

    expect(useVoiceStore.getState().connectedChannelId).toBeNull();
    await vi.waitFor(() => expect(calls("voice_leave")).toHaveLength(1));
    expect(mocks.playPresenceSound).not.toHaveBeenCalled();
  });

  it("fails the join when the engine cannot connect", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "voice_join") throw "voice connection failed: unreachable";
      return undefined;
    });
    await join();

    expect(useVoiceStore.getState()).toMatchObject({
      connectedChannelId: null,
      connecting: false,
      connectionError: "voice connection failed: unreachable",
    });
    // The screen room started alongside, and went with the failed join.
    expect(FakeRoom.created).toHaveLength(1);
    expect(FakeRoom.created[0].disconnect).toHaveBeenCalled();
  });

  it("sends setting changes to the engine, in a call or not", async () => {
    useVoiceStore.getState().updateAudioSetting("audioInputDeviceId", "coreaudio:usb-mic");
    useVoiceStore.getState().updateAudioSetting("micVolume", 1.5);

    await vi.waitFor(() => expect(calls("voice_configure")).toEqual(expect.arrayContaining([
      { settings: { inputDevice: "coreaudio:usb-mic" } },
      { settings: { micVolume: 1.5 } },
    ])));
  });

  // The engine plays them (in its own mix, on the press): the switches silence them there.
  it("has the push-to-talk sounds on until turned off, each on its own, saved", async () => {
    await join();
    expect(calls("voice_configure").slice(-1)[0]).toMatchObject({ settings: { pushToTalkOnSound: true, pushToTalkOffSound: true } });

    useVoiceStore.getState().updateAudioSetting("pushToTalkOnSound", false);
    expect(calls("voice_configure").slice(-1)[0]).toEqual({ settings: { pushToTalkOnSound: false } });
    useVoiceStore.getState().updateAudioSetting("pushToTalkOffSound", false);
    expect(calls("voice_configure").slice(-1)[0]).toEqual({ settings: { pushToTalkOffSound: false } });
    expect(JSON.parse(localStorage.getItem("flux-audio-settings") ?? "{}")).toMatchObject({ pushToTalkOnSound: false, pushToTalkOffSound: false });

    useVoiceStore.getState().updateAudioSetting("pushToTalkOnSound", true);
    expect(calls("voice_configure").slice(-1)[0]).toEqual({ settings: { pushToTalkOnSound: true } });
    useVoiceStore.getState().updateAudioSetting("pushToTalkOffSound", true);
  });

  it("turns noise suppression off and on, saved", async () => {
    useVoiceStore.getState().updateAudioSetting("noiseSuppression", false);

    await vi.waitFor(() => expect(calls("voice_configure")).toContainEqual({ settings: { noiseSuppression: false } }));
    expect(JSON.parse(localStorage.getItem("flux-audio-settings")!)).toMatchObject({ noiseSuppression: false });
    expect(JSON.parse(localStorage.getItem("flux-audio-settings")!)).not.toHaveProperty("noiseModel");
  });

  it("says why noise suppression is off, and gives the notice once a run", () => {
    useNativeVoiceStore.setState({ noiseOff: null, noiseNotice: null, noiseNoticed: false });
    const stats = (running: boolean, noiseOff: string | null) =>
      ({ type: "stats", stats: { running, micTest: true, noiseOff, devices: { input: null, output: null } } });

    // At launch the model failed to build: settings say so, the notice waits for a call or the mic test.
    emit({ type: "noise", off: "unavailable" });
    expect(useNativeVoiceStore.getState()).toMatchObject({ noiseOff: "unavailable", noiseNotice: null });
    emit(stats(true, "unavailable"));
    expect(useNativeVoiceStore.getState().noiseNotice).toBe("unavailable");

    // Dismissed, it never comes back this run, whatever happens next.
    useNativeVoiceStore.setState({ noiseNotice: null });
    emit({ type: "noise", off: null });
    expect(useNativeVoiceStore.getState().noiseOff).toBeNull();
    emit({ type: "noise", off: "unavailable" });
    emit(stats(true, "unavailable"));
    expect(useNativeVoiceStore.getState()).toMatchObject({ noiseOff: "unavailable", noiseNotice: null });
  });

  it("applies a channel's new bitrate to the call", async () => {
    await join();
    useVoiceStore.getState().applyBitrate(64_000);
    await vi.waitFor(() => expect(calls("voice_set_bitrate")).toEqual([{ bitrate: 64_000 }]));
  });
});

describe("switching calls", () => {
  it("drops the previous call when switching and moves the announcement", async () => {
    await join("ch1");
    await join("ch2");

    expect(calls("voice_leave")).toHaveLength(1);
    expect(FakeRoom.created[0].disconnect).toHaveBeenCalled();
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
    let resolve!: (tokens: object) => void;
    mocks.getVoiceToken.mockReturnValue(new Promise((r) => { resolve = r; }));
    const joining = useVoiceStore.getState().joinVoiceChannel("ch1");
    useVoiceStore.getState().leaveVoiceChannel();
    resolve({ token: "t", url: "wss://lk", screenToken: null, screenUrl: null });
    await joining;

    expect(calls("voice_join")).toEqual([]);
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: null, connecting: false });
    expect(voiceStateUpdates()).toEqual([]);
  });

  it("drops a join the engine finishes after another one started", async () => {
    let finish!: (joined: object) => void;
    const first = new Promise((r) => { finish = r; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "voice_join") return undefined;
      return calls("voice_join").length === 1 ? first : { identity: "me", name: "Me" };
    });
    const joining = useVoiceStore.getState().joinVoiceChannel("ch1");
    await vi.waitFor(() => expect(calls("voice_join")).toHaveLength(1));
    await join("ch2");
    finish({ identity: "me", name: "Me" });
    await joining;

    expect(useVoiceStore.getState().connectedChannelId).toBe("ch2");
    expect(voiceStateUpdates()).toEqual(["join:ch2"]);
    // Each join started its screen room; the dropped one's is gone.
    expect(FakeRoom.created).toHaveLength(2);
    expect(FakeRoom.created[0].disconnect).toHaveBeenCalled();
    expect(useVoiceStore.getState().screenRoom).toBe(FakeRoom.created[1]);
  });
});

describe("encryption", () => {
  const gatewayEvent = (event: object) => mocks.gatewayHandlers.forEach((handler) => handler(event));

  it("joins the call's group after telling the gateway it speaks the protocol", async () => {
    await join();

    expect(mocks.send).toHaveBeenCalledWith({ type: "voice_state_update", channelId: "ch1", action: "join", e2ee: 1 });
    expect(FakeCallE2EE.created.map((call) => call.options)).toMatchObject([{ channelId: "ch1", selfUserId: "me" }]);
    expect(useVoiceStore.getState().e2ee?.state).toBe("securing");
  });

  it("hands the gateway's e2ee events to the call", async () => {
    await join();
    gatewayEvent({ type: "e2ee_execute", channelId: "ch1", epoch: 3 });
    gatewayEvent({ type: "voice_state", channelId: "ch1", participants: [{ userId: "me", username: "Me" }] });

    expect(FakeCallE2EE.created[0].handled).toEqual([{ type: "e2ee_execute", channelId: "ch1", epoch: 3 }]);
  });

  it("rejoins the group as a newcomer after a gateway reconnect", async () => {
    await join();
    mocks.connectHandlers.forEach((handler) => handler());
    await flush();

    expect(voiceStateUpdates()).toEqual(["join:ch1", "join:ch1"]);
    expect(FakeCallE2EE.created).toHaveLength(2);
    expect(FakeCallE2EE.created[0].disposed).toBe(true);
  });

  it("drops the call's encryption on leaving", async () => {
    await join();
    useVoiceStore.getState().leaveVoiceChannel();

    expect(FakeCallE2EE.created[0].disposed).toBe(true);
    expect(useVoiceStore.getState().e2ee).toBeNull();
  });
});

describe("deafen", () => {
  it("keeps a user muted who was muted before deafening", async () => {
    await join();
    const { toggleMute, toggleDeafen } = useVoiceStore.getState();
    toggleMute();
    toggleDeafen();
    toggleDeafen();
    expect(useVoiceStore.getState().isMuted).toBe(true);
  });

  it("restores exactly the mute from before, push to talk or not", async () => {
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    const { toggleDeafen } = useVoiceStore.getState();
    toggleDeafen();
    expect(useVoiceStore.getState().isMuted).toBe(true);
    toggleDeafen();
    // Unmuted, as before: push to talk is the engine's to hold back, not a mute.
    expect(useVoiceStore.getState().isMuted).toBe(false);
    expect(calls("voice_set_hold")).toEqual([]);
  });

  it("silences screen share audio, and follows speaker volume except while deafened", async () => {
    await join();
    const room = FakeRoom.created[0];
    // bob is in the call's group, streaming, and we watch: his stream's audio comes and decrypts.
    const frames = verifiedFramesOf(room)!;
    frames.setGroup({ epoch: 0, members: ["me", "bob"], liveEpochs: [0] });
    const bob = room.addRemote("bob-stream");
    room.subscribe(bob, "TR_bob_audio");
    useVoiceStore.getState().watchScreenShare("bob");
    const track = room.subscribe(bob, "TR_bob_audio");
    frames.noteDecrypted("bob-stream", track.mediaStreamID, 0);
    const gain = () => (track.plugins[0] as FakeGain).gain.value;
    const { updateAudioSetting, toggleDeafen } = useVoiceStore.getState();
    updateAudioSetting("speakerVolume", 0.5);
    expect(gain()).toBe(0.5);
    toggleDeafen();
    expect(gain()).toBe(0);
    updateAudioSetting("speakerVolume", 0.8);
    expect(gain()).toBe(0);
    toggleDeafen();
    expect(gain()).toBe(0.8);
  });
});

describe("the webview's sound on voice's output device", () => {
  const SPEAKERS = { id: "{0.0.0.00000000}.{speakers}", name: "Speakers (Realtek(R) Audio)", isDefault: true };
  const HEADSET = { id: "{0.0.0.00000000}.{headset}", name: "Headset Earphone (Arctis 7 Chat)", isDefault: false };
  const STATUS = { input: null, output: null, inputError: null, outputError: null, inputFallback: false, outputFallback: false };
  /** What WebView2 lists to the app's pages (granted the microphone permission by the shell). */
  const WEBVIEW_OUTPUTS = [
    { kind: "audiooutput", deviceId: "default", label: "Default - Speakers (Realtek(R) Audio)" },
    { kind: "audiooutput", deviceId: "spk", label: "Speakers (Realtek(R) Audio)" },
    { kind: "audiooutput", deviceId: "hs", label: "Headset Earphone (Arctis 7 Chat)" },
  ];
  let engineOutputs = [SPEAKERS, HEADSET];

  beforeEach(() => {
    resetAudioOutput();
    engineOutputs = [SPEAKERS, HEADSET];
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: { enumerateDevices: async () => WEBVIEW_OUTPUTS } });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "voice_join") return { identity: "me", name: "Me" };
      if (command === "voice_devices") return { inputs: [], outputs: engineOutputs };
      return undefined;
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  const context = () => audioContext() as unknown as FakeAudioContext;

  it("plays stream audio and the app's sounds on the device chosen for voice, live as it changes", async () => {
    await join();
    const { updateAudioSetting } = useVoiceStore.getState();
    updateAudioSetting("audioOutputDeviceId", HEADSET.id);
    await vi.waitFor(() => expect(context().sinkId).toBe("hs"));
    // Stream audio plays through that context (the screen room's webAudioMix).
    expect((FakeRoom.created[0].options as { webAudioMix?: { audioContext: unknown } }).webAudioMix?.audioContext).toBe(context());
    // The engine was told too.
    expect(calls("voice_configure")).toContainEqual({ settings: { outputDevice: HEADSET.id } });

    updateAudioSetting("audioOutputDeviceId", SPEAKERS.id);
    await vi.waitFor(() => expect(context().sinkId).toBe("spk"));
    // The system default: the webview's own default too, so it follows Windows' choice.
    updateAudioSetting("audioOutputDeviceId", "");
    await vi.waitFor(() => expect(context().sinkId).toBe(""));
  });

  it("falls back to the system default while the chosen device is unplugged, as voice does, and goes back", async () => {
    useVoiceStore.getState().updateAudioSetting("audioOutputDeviceId", HEADSET.id);
    await vi.waitFor(() => expect(context().sinkId).toBe("hs"));

    // The engine says the device list changed: the headset is gone.
    emit({ type: "devices", devices: { inputs: [], outputs: [SPEAKERS] }, status: STATUS });
    await vi.waitFor(() => expect(context().sinkId).toBe(""));
    emit({ type: "devices", devices: { inputs: [], outputs: [SPEAKERS, HEADSET] }, status: STATUS });
    await vi.waitFor(() => expect(context().sinkId).toBe("hs"));
  });
});

describe("push to talk", () => {
  const bindKey = (key: string | null = "Backquote") => {
    if (key) useKeybindsStore.getState().setKeybind("push-to-talk", key, key);
    else useKeybindsStore.getState().clearKeybind("push-to-talk");
  };
  /** The input mode the engine was last told. */
  const mode = () => calls("voice_configure")
    .map((args) => (args as { settings: Record<string, unknown> }).settings)
    .filter((settings) => "inputMode" in settings)
    .map((settings) => settings.inputMode)
    .slice(-1)[0];
  const mic = (transmitting: boolean, server: { muted?: boolean; deafened?: boolean } = {}) =>
    emit({ type: "mic", transmitting, serverMuted: server.muted ?? false, serverDeafened: server.deafened ?? false });

  afterEach(() => {
    useKeybindsStore.getState().stopRecording();
  });

  it("joins in push to talk once it is on and a key is bound: unmuted, and not sending", async () => {
    bindKey();
    useVoiceStore.getState().setPushToTalk(true);
    await join();

    expect(mode()).toBe("pushToTalk");
    expect(calls("voice_join")[0]).toMatchObject({ request: { muted: false } });
    // The gate itself is the engine's; voice gating is sent as set, the engine stands it down.
    expect(calls("voice_configure").slice(-1)[0]).toMatchObject({ settings: { voiceGating: false, inputMode: "pushToTalk" } });
    expect(useVoiceStore.getState()).toMatchObject({ isMuted: false, transmitting: false });
  });

  it("is voice activity with a key bound but the switch off, which keeps the key", async () => {
    bindKey();
    await join();
    expect(mode()).toBe("voiceActivity");
    useVoiceStore.getState().setPushToTalk(true);
    await vi.waitFor(() => expect(mode()).toBe("pushToTalk"));
    useVoiceStore.getState().setPushToTalk(false);
    await vi.waitFor(() => expect(mode()).toBe("voiceActivity"));
    expect(pushToTalkKey()).toBe("Backquote");
  });

  it("turned on with no key, records one and stays voice activity until it is set", async () => {
    await join();
    useVoiceStore.getState().setPushToTalk(true);
    expect(useKeybindsStore.getState().recording).toBe("push-to-talk");
    await vi.waitFor(() => expect(mode()).toBe("voiceActivity"));
    useKeybindsStore.getState().setKeybind("push-to-talk", "Backquote", "`");
    await vi.waitFor(() => expect(mode()).toBe("pushToTalk"));
    // Turned off while still recording: the recording ends too.
    bindKey(null);
    useVoiceStore.getState().setPushToTalk(true);
    useVoiceStore.getState().setPushToTalk(false);
    expect(useKeybindsStore.getState().recording).toBeNull();
  });

  it("follows the key being bound, moved or cleared mid-call", async () => {
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    expect(mode()).toBe("voiceActivity");
    bindKey("KeyV");
    await vi.waitFor(() => expect(mode()).toBe("pushToTalk"));
    const sent = calls("voice_configure").length;
    bindKey("KeyB");
    await flush();
    expect(calls("voice_configure")).toHaveLength(sent);
    bindKey(null);
    await vi.waitFor(() => expect(mode()).toBe("voiceActivity"));
  });

  it("opens for nothing but the key: unmuting, the toggle and undeafening move only the mute", async () => {
    bindKey();
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    const configured = calls("voice_configure").length;
    const { toggleMute, toggleDeafen } = useVoiceStore.getState();
    toggleMute();
    toggleMute();
    toggleDeafen();
    toggleDeafen();
    await flush();
    expect(calls("voice_set_muted")).toEqual([{ muted: true }, { muted: false }, { muted: true }, { muted: false }]);
    expect(calls("voice_set_hold")).toEqual([]);
    expect(calls("voice_configure")).toHaveLength(configured);
  });

  it("holds the key in the engine, apart from the mute", async () => {
    bindKey();
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    const { holdKey } = useVoiceStore.getState();
    holdKey("talk", true);
    holdKey("talk", false);
    holdKey("mute", true);
    await vi.waitFor(() => expect(calls("voice_set_hold")).toEqual([
      { key: "talk", down: true }, { key: "talk", down: false }, { key: "mute", down: true },
    ]));
    expect(calls("voice_set_muted")).toEqual([]);
    expect(useVoiceStore.getState().isMuted).toBe(false);
  });

  it("sends no key outside a call", () => {
    useVoiceStore.getState().holdKey("talk", true);
    expect(calls("voice_set_hold")).toEqual([]);
  });

  it("shows what the engine says it sends, and what the server holds back", async () => {
    bindKey();
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    mic(true);
    expect(useVoiceStore.getState().transmitting).toBe(true);
    mic(false, { muted: true });
    expect(useVoiceStore.getState()).toMatchObject({ transmitting: false, serverMuted: true, serverDeafened: false });
    useVoiceStore.getState().leaveVoiceChannel();
    expect(useVoiceStore.getState()).toMatchObject({ transmitting: false, serverMuted: false });
  });

  it("keeps the engine's word from before the call counts as joined", async () => {
    let joined!: (value: unknown) => void;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "voice_join") return new Promise((resolve) => { joined = resolve; });
      return undefined;
    });
    const joining = useVoiceStore.getState().joinVoiceChannel("ch1");
    await vi.waitFor(() => expect(calls("voice_join")).toHaveLength(1));
    // The engine says where the gate stands as the call starts, before join resolves.
    mic(true);
    expect(useVoiceStore.getState().transmitting).toBe(false);
    joined({ identity: "me", name: "Me" });
    await joining;
    expect(useVoiceStore.getState().transmitting).toBe(true);
  });
});

describe("a call that moves to another voice server", () => {
  const moved = (channelId = "ch1") => mocks.gatewayHandlers.forEach((h) => h({ type: "voice_server_changed", channelId }));
  const there = () => mocks.getVoiceToken.mockResolvedValue({ token: "voice-2", url: "wss://lk2", screenToken: "screen-2", screenUrl: "wss://lk2" });

  it("is joined again there, still muted, with nobody told and no sound", async () => {
    await join();
    useVoiceStore.getState().toggleMute();
    mocks.send.mockClear();
    mocks.playPresenceSound.mockClear();
    there();
    moved();
    // As far as the page shows, we never left.
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: "ch1", isMuted: true, localIdentity: "me" });
    // The old connection's end arrives late: it isn't the new one's.
    emit({ type: "connection", state: "disconnected" });
    await vi.waitFor(() => expect(calls("voice_join")).toHaveLength(2));
    await flush();
    expect(calls("voice_join")[1]).toMatchObject({ request: { url: "wss://lk2", token: "voice-2", muted: true, deafened: false } });
    expect(useVoiceStore.getState()).toMatchObject({ connectedChannelId: "ch1", isMuted: true, connectionError: null });
    expect(voiceStateUpdates()).toEqual([]);
    expect(mocks.playPresenceSound).not.toHaveBeenCalled();
    // The screen room is the new server's, and the call's encryption starts afresh.
    expect(FakeRoom.created).toHaveLength(2);
    await vi.waitFor(() => expect(FakeCallE2EE.created).toHaveLength(2));
    // From here on a disconnect is this connection's.
    emit({ type: "connection", state: "disconnected" });
    expect(useVoiceStore.getState().connectedChannelId).toBeNull();
  });

  it("keeps the deafen, and what was pressed on the way", async () => {
    await join();
    useVoiceStore.getState().toggleDeafen();
    there();
    let connect!: () => void;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "voice_join") return undefined;
      await new Promise<void>((resolve) => (connect = resolve));
      return { identity: "me", name: "Me" };
    });
    moved();
    await vi.waitFor(() => expect(calls("voice_join")).toHaveLength(2));
    expect(calls("voice_join")[1]).toMatchObject({ request: { muted: true, deafened: true } });
    useVoiceStore.getState().toggleDeafen();
    mocks.invoke.mockClear();
    connect();
    await vi.waitFor(() => expect(calls("voice_set_deafened")).toEqual([{ deafened: false }]));
    expect(calls("voice_set_muted")).toEqual([{ muted: false }]);
    expect(useVoiceStore.getState()).toMatchObject({ isMuted: false, isDeafened: false });
  });

  it("leaves the call, saying why, when this app can't follow", async () => {
    await join();
    mocks.getVoiceToken.mockRejectedValue(new Error("Update Flux to join."));
    moved();
    await vi.waitFor(() => expect(useVoiceStore.getState().connectionError).toBe("Update Flux to join."));
    expect(useVoiceStore.getState().connectedChannelId).toBeNull();
    expect(voiceStateUpdates()).toEqual(["join:ch1", "leave:ch1"]);
  });

  it("starts a join on its way over, and leaves other calls alone", async () => {
    await join();
    moved("ch2");
    await flush();
    expect(calls("voice_join")).toHaveLength(1);
    leaveAndReset();
    mocks.invoke.mockClear();

    let first!: (value: object) => void;
    mocks.getVoiceToken.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)));
    const joining = useVoiceStore.getState().joinVoiceChannel("ch1");
    there();
    moved();
    first({ token: "voice-t", url: "wss://lk", screenToken: null, screenUrl: null });
    await joining;
    await vi.waitFor(() => expect(useVoiceStore.getState().connectedChannelId).toBe("ch1"));
    expect(calls("voice_join")).toMatchObject([{ request: { url: "wss://lk2" } }]);
  });
});

describe("server mute and deafen", () => {
  const gatewayEvent = (event: object) => mocks.gatewayHandlers.forEach((handler) => handler(event));
  const occupants = (me: object, bob: object = {}) => gatewayEvent({
    type: "voice_state",
    channelId: "ch1",
    participants: [{ userId: "me", username: "Me", ...me }, { userId: "bob", username: "Bob", ...bob }],
  });

  it("shows a moderator's mute and deafen of us and of others, from the gateway and the engine", async () => {
    await join();
    emit(participants());
    occupants({ serverMuted: true }, { serverDeafened: true });
    expect(useVoiceStore.getState()).toMatchObject({ serverMuted: true, serverDeafened: false, isMuted: false });
    expect(useVoiceStore.getState().participants).toEqual([
      { userId: "me", username: "Me", isMuted: true, isDeafened: false, moderated: true },
      { userId: "bob", username: "Bob", isMuted: true, isDeafened: true, moderated: true },
    ]);
    // LiveKit's word alone (the engine's) is enough too.
    occupants({});
    expect(useVoiceStore.getState().serverMuted).toBe(false);
    emit({ type: "mic", transmitting: false, serverMuted: false, serverDeafened: true });
    expect(useVoiceStore.getState()).toMatchObject({ serverDeafened: true, transmitting: false });
    // Lifted: our own mute is as we left it.
    emit({ type: "mic", transmitting: true, serverMuted: false, serverDeafened: false });
    expect(useVoiceStore.getState()).toMatchObject({ serverMuted: false, serverDeafened: false, isMuted: false, transmitting: true });
  });
});

/**
 * The engine mutes our microphone track whenever it isn't sending, and that is what everyone
 * else's client shows of us: our own tile shows exactly the same, never our mute setting alone.
 */
describe("your own mute, as the others see it", () => {
  const mic = (transmitting: boolean) => emit({ type: "mic", transmitting, serverMuted: false, serverDeafened: false });
  const me = () => useVoiceStore.getState().participants.find((p) => p.userId === "me");
  const bindKey = (action: "push-to-talk" | "push-to-mute", key: string) => useKeybindsStore.getState().setKeybind(action, key, key);

  afterEach(() => {
    useKeybindsStore.getState().clearKeybind("push-to-mute");
  });

  it("shows you muted while push to mute is held, and not a moment after, your mute untouched", async () => {
    bindKey("push-to-mute", "Mouse3");
    await join();
    mic(true);
    emit(participants());
    expect(me()?.isMuted).toBe(false);

    // Held in the window: the engine closes the gate and says so.
    useVoiceStore.getState().holdKey("mute", true);
    mic(false);
    expect(me()).toMatchObject({ isMuted: true, isDeafened: false, moderated: false });
    expect(useVoiceStore.getState()).toMatchObject({ isMuted: false, heldKeys: { talk: 0, mute: 1 } });

    useVoiceStore.getState().holdKey("mute", false);
    mic(true);
    expect(me()?.isMuted).toBe(false);
    expect(useVoiceStore.getState()).toMatchObject({ isMuted: false, heldKeys: { talk: 0, mute: 0 } });

    // Held with Flux in the background: the global hook's reports, the engine's word the same.
    useVoiceStore.getState().globalHold("mute", true);
    mic(false);
    expect(me()?.isMuted).toBe(true);
    expect(useVoiceStore.getState().heldKeys.mute).toBe(2);
    useVoiceStore.getState().globalHold("mute", false);
    mic(true);
    expect(me()?.isMuted).toBe(false);
    expect(calls("voice_set_muted")).toEqual([]);
  });

  // Under push to talk the others see us muted until the key is held: so do we.
  it("shows you muted while push to talk waits for its key, and live while it's held", async () => {
    bindKey("push-to-talk", "Backquote");
    useVoiceStore.getState().setPushToTalk(true);
    await join();
    mic(false);
    emit(participants());
    expect(me()?.isMuted).toBe(true);
    expect(useVoiceStore.getState().isMuted).toBe(false);

    useVoiceStore.getState().holdKey("talk", true);
    mic(true);
    expect(me()?.isMuted).toBe(false);
    useVoiceStore.getState().holdKey("talk", false);
    mic(false);
    expect(me()?.isMuted).toBe(true);
  });

  it("forgets every hold on leaving", async () => {
    await join();
    useVoiceStore.getState().holdKey("mute", true);
    useVoiceStore.getState().globalHold("talk", true);
    leaveAndReset();
    expect(useVoiceStore.getState().heldKeys).toEqual({ talk: 0, mute: 0 });
    // Outside a call nothing is noted.
    useVoiceStore.getState().globalHold("mute", true);
    expect(useVoiceStore.getState().heldKeys).toEqual({ talk: 0, mute: 0 });
  });
});

/**
 * Toggle mute and toggle deafen from the global hook (Flux in the background): the same toggle the
 * buttons run, once a press, its sound, the engine and what everyone sees included.
 */
describe("toggle keys heard by the global hook", () => {
  let stopListening: () => void = () => {};
  type KeyChannel = { onmessage: (message: unknown) => void };
  const hookChannel = () => (calls("start_global_key_listen").slice(-1)[0] as { onKey: KeyChannel } | undefined)?.onKey;
  const press = (action: string) => hookChannel()!.onmessage({ action, down: true });
  const focused = (front: boolean) => vi.spyOn(document, "hasFocus").mockReturnValue(front);
  const keydown = (code: string) => window.dispatchEvent(new KeyboardEvent("keydown", { code, cancelable: true }));

  beforeEach(async () => {
    useKeybindsStore.getState().setKeybind("toggle-mute", "KeyM", "M");
    useKeybindsStore.getState().setKeybind("toggle-deafen", "KeyD", "D");
    await join();
    emit({ type: "mic", transmitting: true, serverMuted: false, serverDeafened: false });
    emit(participants());
    stopListening = listenForKeybinds();
    await vi.waitFor(() => expect(hookChannel()).toBeDefined());
  });

  afterEach(() => {
    stopListening();
    vi.restoreAllMocks();
    useKeybindsStore.getState().clearKeybind("toggle-mute");
    useKeybindsStore.getState().clearKeybind("toggle-deafen");
  });

  it("mutes and unmutes once a press, as the button does", async () => {
    focused(false);
    press("toggle-mute");
    await vi.waitFor(() => expect(calls("voice_set_muted")).toEqual([{ muted: true }]));
    expect(useVoiceStore.getState().isMuted).toBe(true);
    expect(useVoiceStore.getState().participants[0]).toMatchObject({ userId: "me", isMuted: true });
    expect(playMuteSound).toHaveBeenCalledTimes(1);

    press("toggle-mute");
    await vi.waitFor(() => expect(calls("voice_set_muted")).toEqual([{ muted: true }, { muted: false }]));
    expect(useVoiceStore.getState().isMuted).toBe(false);
    expect(useVoiceStore.getState().participants[0]).toMatchObject({ userId: "me", isMuted: false });
    expect(playUnmuteSound).toHaveBeenCalledTimes(1);

    press("toggle-deafen");
    await vi.waitFor(() => expect(calls("voice_set_deafened")).toEqual([{ deafened: true }]));
    expect(useVoiceStore.getState()).toMatchObject({ isDeafened: true, isMuted: true });
  });

  it("toggles once with Flux in front, the window's press and the hook's report of it alike", async () => {
    focused(true);
    keydown("KeyM");
    press("toggle-mute");
    await flush();
    expect(calls("voice_set_muted")).toEqual([{ muted: true }]);
    expect(useVoiceStore.getState().isMuted).toBe(true);
    expect(playMuteSound).toHaveBeenCalledTimes(1);
  });
});
