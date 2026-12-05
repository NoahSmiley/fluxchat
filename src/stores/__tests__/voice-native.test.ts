import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeRoom, installMediaFakes } from "./voice-fakes.js";

const mocks = vi.hoisted(() => ({
  getVoiceToken: vi.fn(),
  send: vi.fn(),
  playPresenceSound: vi.fn(),
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listeners: [] as ((event: { payload: unknown }) => void)[],
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/tauri.js", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.push(handler);
    return () => {};
  }),
}));
vi.mock("@/lib/api/index.js", () => ({ getVoiceToken: mocks.getVoiceToken }));
vi.mock("@/lib/ws.js", () => ({ gateway: { send: mocks.send, on: vi.fn(), onConnect: vi.fn() } }));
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
vi.mock("@/stores/spotify/store.js", () => ({ useSpotifyStore: { getState: () => ({ leaveSession: vi.fn() }) } }));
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
vi.mock("@ricky0123/vad-web", () => ({ MicVAD: { new: vi.fn() } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { useNativeVoiceStore } from "@/stores/voice/native.js";

const initialState = useVoiceStore.getState();
const flush = () => new Promise((r) => setTimeout(r, 0));
const calls = (command: string) => mocks.invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);
const emit = (payload: unknown) => mocks.listeners.forEach((listener) => listener({ payload }));

const participants = (bob: { muted?: boolean; deafened?: boolean } = {}) => ({
  type: "participants",
  participants: [
    { identity: "me", name: "Me", isLocal: true, muted: false, deafened: false },
    { identity: "bob", name: "Bob", isLocal: false, muted: bob.muted ?? false, deafened: bob.deafened ?? false },
  ],
});

async function join() {
  await useVoiceStore.getState().joinVoiceChannel("ch1");
  await flush();
}

beforeEach(async () => {
  vi.clearAllMocks();
  installMediaFakes();
  vi.stubGlobal("Worker", class { terminate = vi.fn(); });
  FakeRoom.created = [];
  FakeRoom.onCreate = null;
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
    expect(config).toMatchObject({ settings: { noiseModel: "dpdfnet2", noiseModelManual: false, echoCancellation: true } });
    expect(calls("voice_join")).toEqual([{
      request: { url: "wss://lk", token: "voice-t", bitrate: 96_000, dtx: false, muted: false, deafened: false, volumes: {} },
    }]);
    // The webview carries no voice: its only room is the screen room, and it publishes no mic.
    expect(FakeRoom.created).toHaveLength(1);
    const [screenRoom] = FakeRoom.created;
    expect(screenRoom.connect).toHaveBeenCalledWith("wss://lk", "screen-t");
    expect(screenRoom.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(useVoiceStore.getState()).toMatchObject({
      room: null,
      screenRoom,
      connectedChannelId: "ch1",
      localIdentity: "me",
      connecting: false,
    });
    expect(useVoiceStore.getState().channelParticipants.ch1).toEqual([{ userId: "me", username: "Me" }]);
    expect(mocks.playPresenceSound).toHaveBeenCalledWith("join", undefined);
  });

  it("starts muted under push-to-talk", async () => {
    const { useKeybindsStore } = await import("@/stores/keybinds.js");
    useKeybindsStore.getState().setKeybind("push-to-talk", "KeyV", "V");
    await join();
    useKeybindsStore.getState().clearKeybind("push-to-talk");

    expect(calls("voice_join")[0]).toMatchObject({ request: { muted: true } });
    expect(useVoiceStore.getState().isMuted).toBe(true);
  });

  it("takes participants and speaking indicators from the engine, without ghosts", async () => {
    await join();
    // Someone sharing their screen is in the screen room too; that must not add a tile.
    FakeRoom.created[0].addRemote("bob");
    emit(participants({ muted: true }));

    expect(useVoiceStore.getState().participants).toEqual([
      { userId: "me", username: "Me", isMuted: false, isDeafened: false },
      { userId: "bob", username: "Bob", isMuted: true, isDeafened: false },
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
    expect(FakeRoom.created).toHaveLength(0);
  });

  it("sends setting changes to the engine, in a call or not", async () => {
    useVoiceStore.getState().updateAudioSetting("audioInputDeviceId", "coreaudio:usb-mic");
    useVoiceStore.getState().updateAudioSetting("micVolume", 1.5);

    await vi.waitFor(() => expect(calls("voice_configure")).toEqual(expect.arrayContaining([
      { settings: { inputDevice: "coreaudio:usb-mic" } },
      { settings: { micVolume: 1.5 } },
    ])));
  });

  it("makes a picked noise model a manual choice", async () => {
    useVoiceStore.getState().setNoiseModel("deepfilternet3");

    expect(useVoiceStore.getState().audioSettings).toMatchObject({ noiseModel: "deepfilternet3", noiseModelManual: true });
    await vi.waitFor(() => expect(calls("voice_configure"))
      .toContainEqual({ settings: { noiseModel: "deepfilternet3", noiseModelManual: true } }));
    expect(JSON.parse(localStorage.getItem("flux-audio-settings")!)).toMatchObject({ noiseModel: "deepfilternet3" });
  });

  it("shows why the default model was replaced", () => {
    emit({ type: "model", model: "deepfilternet3", error: null, fallback: "Using DeepFilterNet3: this computer is too slow for DPDFNet-2" });
    expect(useNativeVoiceStore.getState().modelFallback).toBe("Using DeepFilterNet3: this computer is too slow for DPDFNet-2");
  });
});
