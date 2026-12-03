import { Room, Track, isE2EESupported, type RoomOptions } from "livekit-client";
import * as api from "@/lib/api/index.js";
import type { VoiceTokenResponse } from "@/lib/api/voice.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { playPresenceSound } from "@/lib/sounds.js";
import { useAuthStore } from "@/stores/auth.js";
import { hasPushToTalk, useKeybindsStore } from "@/stores/keybinds.js";
import { useSpotifyStore } from "@/stores/spotify/store.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { DEFAULT_BITRATE, setAudioBitrate, startAdaptiveBitrate } from "./bitrate.js";
import { CallEncryption, CallKeys, encryptedRoom } from "./e2ee.js";
import { rampLobbyMusic, stopLobbyMusic, updateLobbyMusic } from "./lobby.js";
import { MicChain, captureOptions } from "./mic.js";
import {
  isNativeVoice, nativeVoice, useNativeVoiceStore,
  type NativeEncryptionState, type NativeParticipant, type NativeSettings, type NativeVoiceEvent,
} from "./native.js";
import { reportDecoders } from "./decode-caps.js";
import { initNativeStream, stopNativeStream, type StreamContext } from "./native-stream.js";
import { displayName, syncParticipants, syncScreenSharers } from "./participants.js";
import { RemoteAudio } from "./remote-audio.js";
import { bindScreenRoom, bindVoiceRoom } from "./room-events.js";
import { SCREEN_SHARE_PUBLISH_DEFAULTS } from "./screen-share.js";
import { saveAudioSettings } from "./settings.js";
import { startSpeakingMonitor } from "./speaking.js";
import type { AudioSettings, VoiceState, VoiceStore, VoiceUser } from "./types.js";

type ChatStore = typeof import("@/stores/chat/store.js").useChatStore;
type E2EEOptions = NonNullable<RoomOptions["e2ee"]>;

/** Who we are in the voice room once joined, and whether we start muted. */
interface Joined {
  identity: string;
  name: string;
  muted: boolean;
}

/**
 * Everything that lives exactly as long as one voice connection.
 *
 * In the desktop app (`native`) voice runs in the native engine and this session holds only the
 * screen room; in a browser it holds the LiveKit voice room, the mic chain and the playback graph
 * too. Either way screen share (and its audio) lives in the screen room.
 */
class VoiceSession {
  room: Room | null = null;
  screenRoom: Room | null = null;
  readonly native: boolean;
  /** The engine's latest participant list (native sessions). */
  nativeParticipants: NativeParticipant[] = [];
  mic: MicChain | null = null;
  /** Remote audio played by the webview: screen share audio, plus voice in a browser. */
  readonly remoteAudio: RemoteAudio;
  /** Restored on undeafen, so deafening never unmutes someone who was muted. */
  mutedBeforeDeafen = false;
  disposed = false;
  private channelBitrate = DEFAULT_BITRATE;
  private stopAdaptiveBitrate: (() => void) | null = null;
  private stopSpeakingMonitor: (() => void) | null = null;
  readonly workers: Worker[] = [];
  /** Frame keys for the browser voice room; null when voice runs in the native engine. */
  readonly voiceKeys: FluxKeyProvider | null;
  /** Frame keys for the screen room. */
  readonly screenKeys = new FluxKeyProvider();
  /** The call's end-to-end encryption, from the gateway voice join on. */
  encryption: CallEncryption | null = null;

  constructor(readonly channelId: string, private readonly store: VoiceStore) {
    this.native = isNativeVoice();
    const { audioSettings } = store.getState();
    // The desktop app's output device ids are the native engine's, which the webview cannot use.
    this.remoteAudio = new RemoteAudio(audioSettings.speakerVolume, this.native ? "" : audioSettings.audioOutputDeviceId);
    this.voiceKeys = this.native ? null : new FluxKeyProvider();
  }

  /** Joins the call's encryption group; the gateway must already have heard the voice join. */
  startEncryption(selfId: string) {
    const keys = new CallKeys(selfId, { voice: this.voiceKeys, screen: this.screenKeys, nativeStream: this.native });
    this.encryption = new CallEncryption(this.channelId, selfId, keys, this.store);
    void this.encryption.start();
  }

  /** Joins the screen room; voice continues without screen share if that fails. */
  async connectScreenRoom(url: string, token: string) {
    const screenRoom = new Room({
      adaptiveStream: false,
      dynacast: true,
      publishDefaults: SCREEN_SHARE_PUBLISH_DEFAULTS,
      e2ee: encryptedRoom(this.screenKeys, this.workers),
    });
    this.screenRoom = screenRoom;
    const store = this.store;
    bindScreenRoom(screenRoom, {
      store,
      remoteAudio: this.remoteAudio,
      onDisconnected: () => {
        if (this.screenRoom !== screenRoom) return;
        this.screenRoom = null;
        store.setState({ screenRoom: null, isScreenSharing: false, screenSharers: [], pinnedScreenShare: null });
      },
    });
    try {
      await screenRoom.setE2EEEnabled(true);
      await screenRoom.connect(url, token);
      // What this client decodes in hardware, for the streamers' codec choice.
      void reportDecoders(screenRoom);
    } catch (e) {
      dbg("voice", "Screen share room unavailable; voice continues without screen share", e);
      this.screenRoom = null;
      screenRoom.removeAllListeners();
    }
  }

  /** Mic processing, speaking indicators and adaptive bitrate, once the mic is published (browser). */
  startLocalAudio(room: Room, settings: AudioSettings, bitrate: number) {
    const micTrack = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
    if (micTrack) {
      this.mic = new MicChain(micTrack, settings);
      void this.mic.start();
    }
    this.channelBitrate = bitrate;
    this.setAdaptiveBitrate(settings.adaptiveBitrate);
    this.stopSpeakingMonitor = startSpeakingMonitor(room, () => this.mic?.level() ?? 0, this.store);
  }

  setAdaptiveBitrate(enabled: boolean) {
    this.stopAdaptiveBitrate?.();
    this.stopAdaptiveBitrate = null;
    if (!this.room) return;
    if (enabled) this.stopAdaptiveBitrate = startAdaptiveBitrate(this.room, this.channelBitrate);
    else setAudioBitrate(this.room, this.channelBitrate);
  }

  /** A new channel bitrate is both the encoder cap and the adaptive ceiling. */
  setChannelBitrate(bitrate: number) {
    this.channelBitrate = bitrate;
    if (this.native) {
      nativeVoice.setBitrate(bitrate).catch((e) => dbg("voice", "Native bitrate change failed", e));
      return;
    }
    if (!this.room) return;
    setAudioBitrate(this.room, bitrate);
    if (this.stopAdaptiveBitrate) this.setAdaptiveBitrate(true);
  }

  /** Mutes through LiveKit, which tells everyone else (unlike voice gating). */
  setMicrophoneMuted(muted: boolean) {
    if (this.native) {
      nativeVoice.setMuted(muted).catch((e) => dbg("voice", "Native mute failed", e));
      return;
    }
    this.room?.localParticipant.setMicrophoneEnabled(!muted).catch((e) => dbg("voice", "setMicrophoneEnabled failed", e));
  }

  /** Silences everything we hear and tells the others. */
  setDeafened(deafened: boolean, speakerVolume: number) {
    this.remoteAudio.setMasterVolume(deafened ? 0 : speakerVolume);
    if (this.native) {
      nativeVoice.setDeafened(deafened).catch((e) => dbg("voice", "Native deafen failed", e));
      return;
    }
    this.room?.localParticipant.setMetadata(JSON.stringify({ deafened }))
      .catch((e) => dbg("voice", "Publishing deafen state failed", e));
  }

  setParticipantVolume(identity: string, volume: number) {
    this.remoteAudio.setParticipantVolume(identity, volume);
    if (this.native) {
      nativeVoice.setParticipantVolume(identity, volume).catch((e) => dbg("voice", "Native volume failed", e));
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSpeakingMonitor?.();
    this.stopAdaptiveBitrate?.();
    this.mic?.dispose();
    this.remoteAudio.dispose();
    this.encryption?.dispose();
    stopLobbyMusic(this.store);
    if (this.native) {
      // Leaving the call or switching rooms ends our stream with it.
      void stopNativeStream();
      nativeVoice.leave().catch((e) => dbg("voice", "Leaving native voice failed", e));
    }
    const closing = [this.screenRoom, this.room].filter((room) => room !== null).map(closeRoom);
    Promise.allSettled(closing).then(() => this.workers.forEach((worker) => worker.terminate()));
  }
}

function closeRoom(room: Room): Promise<void> {
  room.removeAllListeners();
  // Release the mic and screen capture now, not when disconnect() gets to it, so a join that
  // follows can open the devices again.
  for (const publication of room.localParticipant.trackPublications.values()) publication.track?.stop();
  return room.disconnect().catch((e) => dbg("voice", "Room disconnect failed", e));
}

/** The connection being made or held. Joining replaces it; leaving clears it. */
let active: VoiceSession | null = null;
/** The channel the gateway was last told we are in. */
let announcedChannelId: string | null = null;
/** Loaded on first join: the chat store imports this module, so it cannot be imported statically. */
let chatStore: ChatStore | null = null;

export function activeSession(): VoiceSession | null {
  return active;
}

/** Tells the gateway which channel we are in, leaving the previously announced one. */
function announce(channelId: string | null) {
  if (announcedChannelId && announcedChannelId !== channelId) {
    gateway.send({ type: "voice_state_update", channelId: announcedChannelId, action: "leave" });
  }
  if (channelId) gateway.send({ type: "voice_state_update", channelId, action: "join", e2ee: 1 });
  announcedChannelId = channelId;
}

/** After a gateway reconnect or server restart, the server needs to hear where we are again. */
export function reannounceVoiceState() {
  if (!announcedChannelId) return;
  gateway.send({ type: "voice_state_update", channelId: announcedChannelId, action: "join", e2ee: 1 });
  // The server has lost our place in the call's group too: join it again as a newcomer.
  if (active?.channelId === announcedChannelId) void active.encryption?.start();
}

function disconnectedState(): Partial<VoiceState> {
  return {
    room: null,
    screenRoom: null,
    connectedChannelId: null,
    localIdentity: null,
    connecting: false,
    isMuted: false,
    isDeafened: false,
    participants: [],
    speakingUserIds: new Set<string>(),
    isScreenSharing: false,
    screenSharers: [],
    pinnedScreenShare: null,
    e2ee: null,
    e2eeNewKeys: [],
    e2eeUnreadable: new Set<string>(),
  };
}

/** The native engine's participants, with our own tile following the store's mute and deafen state. */
function applyNativeParticipants(store: VoiceStore, list: NativeParticipant[]) {
  const { isMuted, isDeafened } = store.getState();
  const users = list.map((p): VoiceUser => p.isLocal
    ? { userId: p.identity, username: p.name, isMuted, isDeafened }
    : { userId: p.identity, username: p.name, isMuted: p.muted, isDeafened: p.deafened });
  store.setState({ participants: users });
}

/** Rebuilds `participants` from wherever voice runs. */
export function refreshParticipants(store: VoiceStore) {
  if (active?.native) applyNativeParticipants(store, active.nativeParticipants);
  else syncParticipants(store);
}

function voiceRoomOptions(settings: AudioSettings, bitrate: number, e2ee: E2EEOptions): RoomOptions {
  return {
    adaptiveStream: false,
    dynacast: true,
    audioCaptureDefaults: captureOptions(settings),
    publishDefaults: {
      audioPreset: { maxBitrate: bitrate },
      dtx: settings.dtx,
      red: true,
      forceStereo: false,
      stopMicTrackOnMute: false,
      ...SCREEN_SHARE_PUBLISH_DEFAULTS,
    },
    e2ee,
  };
}

/** Voice through livekit-client: the voice room, the mic chain and Web Audio playback. */
async function joinBrowser(
  store: VoiceStore,
  session: VoiceSession,
  { token, url, screenToken, screenUrl }: VoiceTokenResponse,
  bitrate: number,
): Promise<Joined | null> {
  // Calls are end-to-end encrypted (docs/E2EE.md); a browser that can't encrypt can't join.
  if (!isE2EESupported() || !session.voiceKeys) throw new Error("This browser can't encrypt calls, so it can't join them.");
  const { audioSettings } = store.getState();
  const room = new Room(voiceRoomOptions(audioSettings, bitrate, encryptedRoom(session.voiceKeys, session.workers)));
  session.room = room;
  // Older servers have no screen room; screen share then shares the voice room.
  const separateScreenRoom = !!screenToken && !!screenUrl;
  bindVoiceRoom(room, {
    store,
    remoteAudio: session.remoteAudio,
    carriesScreenShare: !separateScreenRoom,
    onMicPublished: () => session.mic?.resync(),
    onDisconnected: () => {
      dbg("voice", "Voice room disconnected by the server or network");
      if (active === session) leaveVoiceChannel(store, { playSound: false });
    },
  });
  await room.setE2EEEnabled(true);
  await room.connect(url, token);
  if (session.disposed) return null;
  if (separateScreenRoom) {
    await session.connectScreenRoom(screenUrl, screenToken);
    if (session.disposed) return null;
  }

  await room.switchActiveDevice("audioinput", audioSettings.audioInputDeviceId || "default");
  await room.localParticipant.setMicrophoneEnabled(true);
  if (session.disposed) return null;
  // Push-to-talk idles muted.
  const muted = hasPushToTalk();
  if (muted) room.localParticipant.setMicrophoneEnabled(false).catch((e) => dbg("voice", "Muting for push-to-talk failed", e));
  room.switchActiveDevice("audiooutput", audioSettings.audioOutputDeviceId || "default").catch(() => {});
  // Settings may have changed while we were connecting.
  session.startLocalAudio(room, store.getState().audioSettings, bitrate);
  const local = room.localParticipant;
  return { identity: local.identity, name: displayName(local), muted };
}

/** Voice through the desktop app's native engine; the webview joins only the screen room. */
async function joinNative(
  store: VoiceStore,
  session: VoiceSession,
  { token, url, screenToken, screenUrl }: VoiceTokenResponse,
  bitrate: number,
): Promise<Joined | null> {
  const { audioSettings, participantVolumes } = store.getState();
  // Push-to-talk idles muted.
  const muted = hasPushToTalk();
  await nativeVoice.configure(nativeSettings(audioSettings));
  const { identity, name } = await nativeVoice.join({
    url, token, bitrate, dtx: audioSettings.dtx, muted, deafened: false, volumes: participantVolumes,
  });
  if (session.disposed) return null;
  if (screenToken && screenUrl) {
    await session.connectScreenRoom(screenUrl, screenToken);
    if (session.disposed) return null;
  } else {
    dbg("voice", "This server has no screen room, so screen share is unavailable in the desktop app");
  }
  return { identity, name, muted };
}

export async function joinVoiceChannel(store: VoiceStore, channelId: string) {
  if (active?.channelId === channelId) return;
  const switching = active !== null;
  active?.dispose();
  const session = new VoiceSession(channelId, store);
  active = session;
  store.setState({ ...(switching && disconnectedState()), connecting: true, connectionError: null });

  try {
    const tokens = await api.getVoiceToken(channelId);
    if (session.disposed) return;

    chatStore ??= (await import("@/stores/chat/store.js")).useChatStore;
    const { channels } = chatStore.getState();
    const bitrate = channels.find((c) => c.id === channelId)?.bitrate ?? DEFAULT_BITRATE;

    const joined = session.native
      ? await joinNative(store, session, tokens, bitrate)
      : await joinBrowser(store, session, tokens, bitrate);
    if (!joined || session.disposed) return;

    const { identity, name, muted } = joined;
    const channelParticipants = { ...store.getState().channelParticipants };
    if (announcedChannelId && channelParticipants[announcedChannelId]) {
      channelParticipants[announcedChannelId] = channelParticipants[announcedChannelId].filter((p) => p.userId !== identity);
    }
    channelParticipants[channelId] = [
      ...(channelParticipants[channelId] ?? []).filter((p) => p.userId !== identity),
      { userId: identity, username: name },
    ];
    store.setState({
      ...disconnectedState(),
      room: session.room,
      screenRoom: session.screenRoom,
      connectedChannelId: channelId,
      localIdentity: identity,
      isMuted: muted,
      channelParticipants,
    });
    refreshParticipants(store);
    syncScreenSharers(store);
    updateLobbyMusic(store);
    playPresenceSound("join", useAuthStore.getState().user?.introSoundUrl);
    announce(channelId);
    session.startEncryption(identity);
  } catch (err) {
    if (session.disposed) return;
    dbg("voice", "Joining voice failed", err);
    session.dispose();
    active = null;
    // A failed switch has already dropped the previous room.
    announce(null);
    store.setState({
      ...disconnectedState(),
      connectionError: err instanceof Error ? err.message : typeof err === "string" ? err : "Failed to connect to voice",
    });
  }
}

export function leaveVoiceChannel(store: VoiceStore, { playSound = true } = {}) {
  const session = active;
  active = null;
  session?.dispose();

  const { connectedChannelId, channelParticipants, localIdentity } = store.getState();
  if (session && playSound) playPresenceSound("leave", useAuthStore.getState().user?.exitSoundUrl);
  useSpotifyStore.getState().leaveSession();
  announce(null);

  const remaining = connectedChannelId && localIdentity
    ? { [connectedChannelId]: (channelParticipants[connectedChannelId] ?? []).filter((p) => p.userId !== localIdentity) }
    : {};
  store.setState({
    ...disconnectedState(),
    channelParticipants: { ...channelParticipants, ...remaining },
  });

  // Rooms are ephemeral: step off one we were viewing right away instead of flashing its join screen.
  const chat = chatStore?.getState();
  const channel = chat?.channels.find((c) => c.id === connectedChannelId);
  if (chat && channel?.isRoom && chat.activeChannelId === channel.id) {
    const fallback = chat.channels.find((c) => c.type === "text" && c.serverId === channel.serverId);
    if (fallback) chat.selectChannel(fallback.id);
  }
}

/** The engine's settings from the store's. */
function nativeSettings(s: AudioSettings): NativeSettings {
  return {
    inputDevice: s.audioInputDeviceId,
    outputDevice: s.audioOutputDeviceId,
    noiseModel: s.noiseModel,
    noiseModelManual: s.noiseModelManual,
    echoCancellation: s.echoCancellation,
    autoGainControl: s.autoGainControl,
    // Push-to-talk stands the speech gate down, as in the browser.
    voiceGating: s.voiceGating && !hasPushToTalk(),
    sensitivity: s.sensitivity,
    micVolume: s.micVolume,
    speakerVolume: s.speakerVolume,
  };
}

/** Which engine settings follow each store setting. */
const NATIVE_SETTING: Partial<Record<keyof AudioSettings, (s: NativeSettings) => Partial<NativeSettings>>> = {
  audioInputDeviceId: ({ inputDevice }) => ({ inputDevice }),
  audioOutputDeviceId: ({ outputDevice }) => ({ outputDevice }),
  noiseModel: ({ noiseModel, noiseModelManual }) => ({ noiseModel, noiseModelManual }),
  noiseModelManual: ({ noiseModel, noiseModelManual }) => ({ noiseModel, noiseModelManual }),
  echoCancellation: ({ echoCancellation }) => ({ echoCancellation }),
  autoGainControl: ({ autoGainControl }) => ({ autoGainControl }),
  voiceGating: ({ voiceGating }) => ({ voiceGating }),
  sensitivity: ({ sensitivity }) => ({ sensitivity }),
  micVolume: ({ micVolume }) => ({ micVolume }),
  speakerVolume: ({ speakerVolume }) => ({ speakerVolume }),
};

function configureNative(store: VoiceStore, key: keyof AudioSettings) {
  const patch = NATIVE_SETTING[key]?.(nativeSettings(store.getState().audioSettings));
  if (!patch) return;
  nativeVoice.configure(patch).catch((e) => {
    dbg("voice", `Native voice rejected ${key}`, e);
    if (key === "noiseModel") useNativeVoiceStore.setState({ modelError: String(e) });
  });
}

/** Live-applies a changed audio setting to the current connection (and the native engine). */
export function applyAudioSetting(store: VoiceStore, key: keyof AudioSettings) {
  const { audioSettings: settings, isDeafened } = store.getState();
  const session = active;
  if (key === "speakerVolume") {
    session?.remoteAudio.setMasterVolume(isDeafened ? 0 : settings.speakerVolume);
    rampLobbyMusic(store);
  }
  if (isNativeVoice()) {
    // The engine applies everything live, in a call or not; DTX applies from the next join.
    configureNative(store, key);
    return;
  }
  if (!session?.room) return;
  switch (key) {
    case "audioOutputDeviceId":
      session.room.switchActiveDevice("audiooutput", settings.audioOutputDeviceId).catch(() => {});
      session.remoteAudio.setOutputDevice(settings.audioOutputDeviceId);
      break;
    case "audioInputDeviceId":
    case "echoCancellation":
    case "autoGainControl":
      void session.mic?.setCapture(settings);
      break;
    case "noiseSuppression":
      void session.mic?.setNoiseSuppression(settings.noiseSuppression);
      break;
    case "voiceGating":
    case "sensitivity":
      void session.mic?.setGating(settings.voiceGating, settings.sensitivity);
      break;
    case "micVolume":
      session.mic?.setVolume(settings.micVolume);
      break;
    case "adaptiveBitrate":
      session.setAdaptiveBitrate(settings.adaptiveBitrate);
      break;
    case "dtx":
      // Negotiated at publish time; takes effect on the next join.
      break;
  }
}

/** Saves and applies a manual noise model choice. */
export function chooseNoiseModel(store: VoiceStore, model: string) {
  const audioSettings = { ...store.getState().audioSettings, noiseModel: model, noiseModelManual: true };
  store.setState({ audioSettings });
  saveAudioSettings(audioSettings);
  useNativeVoiceStore.setState({ modelFallback: null, modelError: null });
  applyAudioSetting(store, "noiseModel");
}

/** Engine encryption states in which a remote participant can't be heard. */
const UNREADABLE_STATES: ReadonlySet<NativeEncryptionState> = new Set(["decryptionFailed", "missingKey", "unencrypted", "internalError"]);

function handleNativeEvent(store: VoiceStore, event: NativeVoiceEvent) {
  const session = active?.native ? active : null;
  const connected = !!session && store.getState().connectedChannelId === session.channelId;
  switch (event.type) {
    case "participants":
      if (!session) return;
      session.nativeParticipants = event.participants;
      if (connected) {
        applyNativeParticipants(store, event.participants);
        updateLobbyMusic(store);
      }
      return;
    case "speaking": {
      if (!connected) return;
      const speaking = new Set(event.identities);
      const { localIdentity, speakingUserIds } = store.getState();
      const startedSpeaking = !!localIdentity && speaking.has(localIdentity) && !speakingUserIds.has(localIdentity);
      store.setState({ speakingUserIds: speaking, ...(startedSpeaking && { lastSpokeAt: Date.now() }) });
      return;
    }
    case "connection":
      if (event.state === "disconnected" && connected) {
        dbg("voice", "Native voice disconnected by the server or network", event.error);
        leaveVoiceChannel(store, { playSound: false });
      } else if (event.state === "reconnecting") {
        dbg("voice", "Native voice reconnecting");
      }
      return;
    case "stats":
      useNativeVoiceStore.setState({ stats: event.stats, modelFallback: event.stats.noiseFallback });
      return;
    case "encryption": {
      if (!connected || event.isLocal) return;
      const unreadable = UNREADABLE_STATES.has(event.state);
      const current = store.getState().e2eeUnreadable;
      if (current.has(event.identity) === unreadable) return;
      const next = new Set(current);
      if (unreadable) next.add(event.identity);
      else next.delete(event.identity);
      store.setState({ e2eeUnreadable: next });
      return;
    }
    case "devices":
      useNativeVoiceStore.setState({ devices: event.devices, deviceStatus: event.status });
      return;
    case "model":
      useNativeVoiceStore.setState({ modelError: event.error, ...(event.fallback && { modelFallback: event.fallback }) });
      return;
  }
}

/** What the native stream needs from the call it starts in; null when not in one. */
function streamContext(store: VoiceStore): StreamContext | null {
  const session = active;
  const { connectedChannelId, localIdentity } = store.getState();
  if (!session?.native || session.disposed || connectedChannelId !== session.channelId || !localIdentity) return null;
  return {
    channelId: session.channelId,
    selfId: localIdentity,
    screenRoom: session.screenRoom,
    syncKey: () => session.encryption?.keys.syncNativeStreamKey() ?? Promise.resolve(),
    isCurrent: () => active === session && !session.disposed,
  };
}

/** In the desktop app: listens to the native engine and keeps its settings in step with the store. */
export function initNativeVoice(store: VoiceStore) {
  if (!isNativeVoice()) return;
  nativeVoice.onEvent((event) => handleNativeEvent(store, event))
    .catch((e) => dbg("voice", "Native voice events unavailable", e));
  initNativeStream(store, () => streamContext(store));
  const push = () => nativeVoice.configure(nativeSettings(store.getState().audioSettings))
    .catch((e) => dbg("voice", "Configuring native voice failed", e));
  void push();
  // Binding or clearing push-to-talk turns the engine's speech gate off or back on.
  let pushToTalk = hasPushToTalk();
  useKeybindsStore.subscribe(() => {
    if (hasPushToTalk() === pushToTalk) return;
    pushToTalk = hasPushToTalk();
    void push();
  });
}
