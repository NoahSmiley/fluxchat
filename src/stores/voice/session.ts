import { Room } from "livekit-client";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { audioContext } from "@/lib/audioContext.js";
import { setCallLevel } from "@/lib/elementGain.js";
import { playPresenceSound } from "@/lib/sounds.js";
import { useAuthStore } from "@/stores/auth.js";
import { pushToTalkKey, useKeybindsStore } from "@/stores/keybinds.js";
import { useMusicStore } from "@/stores/music/store.js";
import { FluxKeyProvider } from "@/lib/e2ee/livekit-keys.js";
import { registerVerifiedFrames } from "@/lib/e2ee/verified-frames.js";
import { CallEncryption, CallKeys, encryptedRoom, screenRoomFrames } from "./e2ee.js";
import { rampLobbyMusic, stopLobbyMusic, updateLobbyMusic } from "./lobby.js";
import {
  nativeVoice, useNativeVoiceStore,
  type NativeEncryptionState, type NativeParticipant, type NativeSettings, type NativeStats, type NativeVoiceEvent,
} from "./native.js";
import { reportDecoders } from "./decode-caps.js";
import { initNativeStream, stopNativeStream, type StreamContext } from "./native-stream.js";
import { followChosenOutput } from "./output.js";
import { callOutputLevel } from "./output-level.js";
import { syncScreenSharers } from "./participants.js";
import { RemoteAudio } from "./remote-audio.js";
import { bindScreenRoom, streamAudioKey } from "./room-events.js";
import { guardIdentity } from "./room-identity.js";
import { selfMuted } from "./self-mute.js";
import type { AudioSettings, HoldKey, InputMode, VoiceState, VoiceStore, VoiceUser } from "./types.js";

type ChatStore = typeof import("@/stores/chat/store.js").useChatStore;

/** The Opus bitrate of a channel that doesn't set one. */
const DEFAULT_BITRATE = 510_000;

/**
 * Everything that lives exactly as long as one voice connection. Voice runs in the desktop app's
 * native engine; the webview holds the screen room (screen share and its audio) and the call's
 * encryption.
 */
class VoiceSession {
  /** The screen room, from when it starts connecting; null once it failed or dropped. */
  screenRoom: Room | null = null;
  /** The screen room connected: the store has it from then on (while this call is the connected one). */
  screenReady = false;
  /** The engine's latest participant list. */
  nativeParticipants: NativeParticipant[] = [];
  /** Screen share audio, which the webview plays. */
  readonly remoteAudio: RemoteAudio;
  /** Restored on undeafen, so deafening never unmutes someone who was muted. */
  mutedBeforeDeafen = false;
  /** The engine's latest word on the microphone, kept from before the call counts as joined. */
  mic = { transmitting: false, serverMuted: false, serverDeafened: false };
  /** A moderator's mute and deafen of us as the gateway says (kept until lifted, in every call). */
  moderation = { muted: false, deafened: false };
  /** The engine is in the call. Until then its events may be the last call's, going. */
  joined = false;
  disposed = false;
  readonly workers: Worker[] = [];
  /** Frame keys for the screen room. */
  readonly screenKeys = new FluxKeyProvider();
  /** What the screen room may show and play: frames its worker decrypted, from the group's members. */
  readonly screenFrames = screenRoomFrames();
  /** The call's end-to-end encryption, from the gateway voice join on. */
  encryption: CallEncryption | null = null;
  /** Stops the screen room following the store (what is watched, who watches). */
  private unbindScreenRoom: (() => void) | null = null;

  constructor(readonly channelId: string, private readonly store: VoiceStore) {
    this.remoteAudio = new RemoteAudio(callOutputLevel(store.getState()), audioContext());
  }

  /** Joins the call's encryption group; the gateway must already have heard the voice join. */
  startEncryption(selfId: string) {
    this.encryption = new CallEncryption(this.channelId, selfId, new CallKeys(selfId, this.screenKeys, this.screenFrames), this.store);
    void this.encryption.start();
  }

  /**
   * Joins the screen room, alongside the voice join rather than before it: the call is on as soon
   * as voice is, and screen shares show once this room is in. Voice continues without screen
   * share if it fails. The room plays screen share audio through the app's one AudioContext
   * (`webAudioMix`), so livekit-client makes no context of its own.
   */
  async connectScreenRoom(url: string, token: string, selfId: string) {
    const ctx = audioContext();
    const screenRoom = new Room({
      adaptiveStream: false,
      e2ee: encryptedRoom(this.screenKeys, this.workers, this.screenFrames),
      ...(ctx && { webAudioMix: { audioContext: ctx } }),
    });
    this.screenRoom = screenRoom;
    registerVerifiedFrames(screenRoom, this.screenFrames);
    const store = this.store;
    this.unbindScreenRoom = bindScreenRoom(screenRoom, store, this.remoteAudio, this.screenFrames, () => {
      if (this.screenRoom !== screenRoom) return;
      this.screenRoom = null;
      this.screenReady = false;
      store.setState({ screenRoom: null, isScreenSharing: false, ...NO_STREAMS });
    });
    try {
      await screenRoom.setE2EEEnabled(true);
      // Nothing of a stream comes until it is watched (subscriptions.ts).
      await screenRoom.connect(url, token, { autoSubscribe: false });
      if (this.disposed || this.screenRoom !== screenRoom) return;
      // Only ever as ourselves: another identity is disconnected (and so leaves the store).
      let mismatched = false;
      guardIdentity(screenRoom, selfId, () => (mismatched = true));
      if (mismatched) return;
      this.screenReady = true;
      if (store.getState().connectedChannelId === this.channelId) {
        store.setState({ screenRoom });
        syncScreenSharers(store);
      }
      // What this client decodes in hardware, for the streamers' codec choice.
      void reportDecoders(screenRoom);
    } catch (e) {
      if (this.disposed) return;
      dbg("voice", "Screen share room unavailable; voice continues without screen share", e);
      this.screenRoom = null;
      this.unbindScreenRoom?.();
      this.unbindScreenRoom = null;
      screenRoom.removeAllListeners();
    }
  }

  setMicrophoneMuted(muted: boolean) {
    nativeVoice.setMuted(muted).catch((e) => dbg("voice", "Native mute failed", e));
  }

  /** The bound hold key went down or up in the window. */
  setHold(key: HoldKey, down: boolean) {
    nativeVoice.setHold(key, down).catch((e) => dbg("keys", `Native ${key} key ${down ? "down" : "up"} failed`, e));
  }

  /**
   * Silences the voices we hear and tells the others. Everything the webview plays for the call
   * goes silent with the store's deafen (followCallLevel).
   */
  setDeafened(deafened: boolean) {
    nativeVoice.setDeafened(deafened).catch((e) => dbg("voice", "Native deafen failed", e));
  }

  /** A streamer's stream audio, at `level` (their stream volume, or 0 muted) under the call's volume. */
  setStreamVolume(userId: string, level: number) {
    this.remoteAudio.setParticipantVolume(streamAudioKey(userId), level);
  }

  setParticipantVolume(identity: string, volume: number) {
    this.remoteAudio.setParticipantVolume(identity, volume);
    nativeVoice.setParticipantVolume(identity, volume).catch((e) => dbg("voice", "Native volume failed", e));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.remoteAudio.dispose();
    this.encryption?.dispose();
    stopLobbyMusic(this.store);
    // Leaving the call or switching rooms ends our stream with it.
    void stopNativeStream();
    nativeVoice.leave().catch((e) => dbg("voice", "Leaving native voice failed", e));
    this.unbindScreenRoom?.();
    this.unbindScreenRoom = null;
    this.screenRoom?.removeAllListeners();
    const closed = this.screenRoom?.disconnect().catch((e) => dbg("voice", "Room disconnect failed", e));
    void Promise.resolve(closed).then(() => this.workers.forEach((worker) => worker.terminate()));
  }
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

/** No streams, none watched: a call's screen room gone. */
const NO_STREAMS = {
  screenSharers: [], watchedScreenShare: null, streamPoppedOut: false, streamViewers: {}, streamStarts: {}, theatreMode: false,
} satisfies Partial<VoiceState>;

function disconnectedState(): Partial<VoiceState> {
  return {
    screenRoom: null,
    connectedChannelId: null,
    localIdentity: null,
    connecting: false,
    isMuted: false,
    isDeafened: false,
    transmitting: false,
    heldKeys: { talk: 0, mute: 0 },
    serverMuted: false,
    serverDeafened: false,
    participants: [],
    speakingUserIds: new Set<string>(),
    isScreenSharing: false,
    ...NO_STREAMS,
    e2ee: null,
    e2eeNewKeys: [],
    e2eeFlags: [],
    e2eeUnreadable: new Set<string>(),
  };
}

/**
 * The engine's participants, with our own tile showing what the others see of us (`selfMuted`:
 * push to mute held and push to talk waiting included), and everyone's following a moderator's
 * mute or deafen as the gateway says.
 */
function applyNativeParticipants(store: VoiceStore, list: NativeParticipant[]) {
  const state = store.getState();
  const { isDeafened, serverMuted, serverDeafened, connectedChannelId, channelParticipants } = state;
  const occupants = connectedChannelId ? channelParticipants[connectedChannelId] ?? [] : [];
  const users = list.map((p): VoiceUser => {
    if (p.isLocal) {
      const moderated = serverMuted || serverDeafened;
      return { userId: p.identity, username: p.name, isMuted: selfMuted(state), isDeafened: isDeafened || serverDeafened, moderated };
    }
    const flags = occupants.find((o) => o.userId === p.identity);
    const moderated = !!(flags?.serverMuted || flags?.serverDeafened);
    return { userId: p.identity, username: p.name, isMuted: p.muted || moderated, isDeafened: p.deafened || !!flags?.serverDeafened, moderated };
  });
  store.setState({ participants: users });
}

/** Whether a moderator has us muted or deafened: LiveKit's word (the engine) or the gateway's. */
function syncModeration(store: VoiceStore, session: VoiceSession) {
  store.setState({
    serverMuted: session.mic.serverMuted || session.moderation.muted,
    serverDeafened: session.mic.serverDeafened || session.moderation.deafened,
  });
}

/**
 * The gateway's occupants of the call we're in changed: a moderator's mute or deafen of anyone,
 * ourselves included, shows at once.
 */
export function noteOccupants(store: VoiceStore, self: { serverMuted?: boolean; serverDeafened?: boolean } | undefined) {
  const session = active;
  if (!session || store.getState().connectedChannelId !== session.channelId) return;
  const moderation = { muted: !!self?.serverMuted, deafened: !!self?.serverDeafened };
  if (moderation.muted !== session.moderation.muted || moderation.deafened !== session.moderation.deafened) {
    dbg("voice", "A moderator's mute and deafen of us", moderation);
    session.moderation = moderation;
    syncModeration(store, session);
  }
  applyNativeParticipants(store, session.nativeParticipants);
}

/** Rebuilds `participants`, e.g. after our own mute changed. */
export function refreshParticipants(store: VoiceStore) {
  if (active) applyNativeParticipants(store, active.nativeParticipants);
}

/**
 * Voice through the native engine; the webview joins only the screen room, at the same time, and
 * the call counts as joined once the engine is in (connectScreenRoom).
 */
async function join(store: VoiceStore, session: VoiceSession, channelId: string, { muted, deafened }: { muted: boolean; deafened: boolean }) {
  // Who we are is who we signed in as, never what the server's token says (docs/E2EE.md,
  // "Whose connection it is"): the call's encryption is ours under this id, and every room
  // must have us under it.
  const selfId = useAuthStore.getState().user?.id;
  if (!selfId) throw new Error("Sign in to join a call");
  const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId);
  if (session.disposed) return null;
  if (screenToken && screenUrl) {
    void session.connectScreenRoom(screenUrl, screenToken, selfId);
  } else {
    dbg("voice", "This server has no screen room, so screen share is unavailable in the desktop app");
  }

  chatStore ??= (await import("@/stores/chat/store.js")).useChatStore;
  const bitrate = chatStore.getState().channels.find((c) => c.id === channelId)?.bitrate ?? DEFAULT_BITRATE;
  const { audioSettings, participantVolumes } = store.getState();
  await nativeVoice.configure(nativeSettings(audioSettings));
  // The engine refuses any other identity, at connect and after every reconnect.
  const { identity, name } = await nativeVoice.join({
    url, token, expectedIdentity: selfId, bitrate, dtx: audioSettings.dtx, muted, deafened, volumes: participantVolumes,
  });
  if (session.disposed) return null;
  if (identity !== selfId) {
    nativeVoice.leave().catch((e) => dbg("voice", "Leaving native voice failed", e));
    throw new Error(`The server connected this client as ${identity}, not as you`);
  }
  session.joined = true;
  return { identity: selfId, name };
}

export async function joinVoiceChannel(store: VoiceStore, channelId: string) {
  if (active?.channelId === channelId) return;
  const switching = active !== null;
  active?.dispose();
  const session = new VoiceSession(channelId, store);
  active = session;
  store.setState({ ...(switching && disconnectedState()), connecting: true, connectionError: null });

  try {
    // Every call starts unmuted; push to talk (sent with the settings) holds the microphone back
    // until its key is held.
    const joined = await join(store, session, channelId, { muted: false, deafened: false });
    if (!joined || session.disposed) return;

    const { identity, name } = joined;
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
      // In already, or the store gets it when it is (connectScreenRoom).
      screenRoom: session.screenReady ? session.screenRoom : null,
      connectedChannelId: channelId,
      localIdentity: identity,
      isMuted: false,
      ...session.mic,
      channelParticipants,
    });
    refreshParticipants(store);
    syncScreenSharers(store);
    updateLobbyMusic(store);
    playPresenceSound("join", useAuthStore.getState().user?.introSoundUrl);
    announce(channelId);
    useMusicStore.getState().attach(channelId);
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

/**
 * The call we're in moved to another voice server (`voice_server_changed`): in again there. To the
 * gateway and the others we never left, so nothing is announced, no sound plays and the room's
 * music plays on. Our mute and deafen hold throughout; a stream of ours ends.
 */
export async function followVoiceServer(store: VoiceStore, channelId: string) {
  const before = active;
  if (before?.channelId !== channelId) return;
  dbg("voice", "The call moved to another voice server");
  active = null;
  before.dispose();
  // Still on the way in: from the start, with a token that leads there.
  if (store.getState().connectedChannelId !== channelId) return joinVoiceChannel(store, channelId);

  const session = new VoiceSession(channelId, store);
  session.mutedBeforeDeafen = before.mutedBeforeDeafen;
  session.moderation = before.moderation;
  active = session;
  store.setState({
    screenRoom: null, isScreenSharing: false, ...NO_STREAMS,
    transmitting: false, heldKeys: { talk: 0, mute: 0 }, speakingUserIds: new Set<string>(),
    e2ee: null, e2eeNewKeys: [], e2eeFlags: [], e2eeUnreadable: new Set<string>(),
  });

  try {
    const { isMuted: muted, isDeafened: deafened } = store.getState();
    const joined = await join(store, session, channelId, { muted, deafened });
    if (!joined || session.disposed) return;
    // Pressed meanwhile.
    const now = store.getState();
    if (now.isMuted !== muted) session.setMicrophoneMuted(now.isMuted);
    if (now.isDeafened !== deafened) session.setDeafened(now.isDeafened);
    store.setState({ transmitting: session.mic.transmitting });
    syncModeration(store, session);
    refreshParticipants(store);
    syncScreenSharers(store);
    updateLobbyMusic(store);
    session.startEncryption(joined.identity);
  } catch (err) {
    if (session.disposed) return;
    dbg("voice", "Following the call to its new voice server failed", err);
    leaveVoiceChannel(store, { playSound: false });
    store.setState({ connectionError: err instanceof Error ? err.message : typeof err === "string" ? err : "Failed to connect to voice" });
  }
}

export function leaveVoiceChannel(store: VoiceStore, { playSound = true } = {}) {
  const session = active;
  active = null;
  session?.dispose();

  const { connectedChannelId, channelParticipants, localIdentity } = store.getState();
  if (session && playSound) playPresenceSound("leave", useAuthStore.getState().user?.exitSoundUrl);
  useMusicStore.getState().detach();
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

/** A new channel bitrate, for the call in progress. */
export function applyBitrate(bitrate: number) {
  if (!active) return;
  nativeVoice.setBitrate(bitrate).catch((e) => dbg("voice", "Native bitrate change failed", e));
}

/** Push to talk once it's switched on and a key is bound; voice activity until then. */
function inputMode(s: AudioSettings, key = pushToTalkKey()): InputMode {
  return s.pushToTalk && key ? "pushToTalk" : "voiceActivity";
}

/** The engine's settings from the store's. */
function nativeSettings(s: AudioSettings): NativeSettings {
  return {
    inputDevice: s.audioInputDeviceId,
    outputDevice: s.audioOutputDeviceId,
    noiseSuppression: s.noiseSuppression,
    echoCancellation: s.echoCancellation,
    autoGainControl: s.autoGainControl,
    // The engine stands the speech gate down itself under push to talk.
    voiceGating: s.voiceGating,
    sensitivity: s.sensitivity,
    micVolume: s.micVolume,
    speakerVolume: s.speakerVolume,
    inputMode: inputMode(s),
    pushToTalkOnSound: s.pushToTalkOnSound,
    pushToTalkOffSound: s.pushToTalkOffSound,
  };
}

/** Which engine settings follow each store setting. */
const NATIVE_SETTING: Partial<Record<keyof AudioSettings, (s: NativeSettings) => Partial<NativeSettings>>> = {
  audioInputDeviceId: ({ inputDevice }) => ({ inputDevice }),
  audioOutputDeviceId: ({ outputDevice }) => ({ outputDevice }),
  noiseSuppression: ({ noiseSuppression }) => ({ noiseSuppression }),
  echoCancellation: ({ echoCancellation }) => ({ echoCancellation }),
  autoGainControl: ({ autoGainControl }) => ({ autoGainControl }),
  voiceGating: ({ voiceGating }) => ({ voiceGating }),
  sensitivity: ({ sensitivity }) => ({ sensitivity }),
  micVolume: ({ micVolume }) => ({ micVolume }),
  speakerVolume: ({ speakerVolume }) => ({ speakerVolume }),
  pushToTalk: ({ inputMode }) => ({ inputMode }),
  pushToTalkOnSound: ({ pushToTalkOnSound }) => ({ pushToTalkOnSound }),
  pushToTalkOffSound: ({ pushToTalkOffSound }) => ({ pushToTalkOffSound }),
};

/**
 * Applies a changed audio setting: the engine takes everything live, in a call or not (DTX from
 * the next join), the speaker volume also sets everything the webview plays for the call
 * (followCallLevel), and the output device also takes the webview's sound with it.
 */
export function applyAudioSetting(store: VoiceStore, key: keyof AudioSettings) {
  const { audioSettings } = store.getState();
  if (key === "audioOutputDeviceId") void followChosenOutput(store);
  const patch = NATIVE_SETTING[key]?.(nativeSettings(audioSettings));
  if (!patch) return;
  if (key === "noiseSuppression") useNativeVoiceStore.setState({ noiseError: null });
  nativeVoice.configure(patch).catch((e) => {
    dbg("voice", `Native voice rejected ${key}`, e);
    if (key === "noiseSuppression") useNativeVoiceStore.setState({ noiseError: String(e) });
  });
}

/**
 * Noise suppression is off although it is on in settings. The first time a call or the mic test
 * runs that way, a notice says so; once a run, never again.
 */
function noteNoiseOff(stats: NativeStats) {
  const { noiseNoticed } = useNativeVoiceStore.getState();
  if (!stats.running || !stats.noiseOff || noiseNoticed) return;
  useNativeVoiceStore.setState({ noiseNotice: stats.noiseOff, noiseNoticed: true });
}

/** Engine encryption states in which a remote participant can't be heard. */
const UNREADABLE_STATES: ReadonlySet<NativeEncryptionState> = new Set(["decryptionFailed", "missingKey", "unencrypted", "internalError"]);

function handleNativeEvent(store: VoiceStore, event: NativeVoiceEvent) {
  const session = active;
  const connected = !!session?.joined && store.getState().connectedChannelId === session.channelId;
  switch (event.type) {
    case "participants":
      if (!session) return;
      session.nativeParticipants = event.participants;
      if (connected) {
        applyNativeParticipants(store, event.participants);
        updateLobbyMusic(store);
      }
      return;
    case "mic": {
      if (!session) return;
      session.mic = { transmitting: event.transmitting, serverMuted: event.serverMuted, serverDeafened: event.serverDeafened };
      dbg("voice", `Microphone ${event.transmitting ? "sent" : "not sent"}`, session.mic);
      if (!connected) return;
      store.setState({ transmitting: event.transmitting });
      syncModeration(store, session);
      refreshParticipants(store);
      return;
    }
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
      useNativeVoiceStore.setState({ stats: event.stats, noiseOff: event.stats.noiseOff });
      noteNoiseOff(event.stats);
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
      // The chosen output device may have come or gone: the webview's sound follows voice's.
      void followChosenOutput(store, event.devices);
      return;
    case "noise":
      useNativeVoiceStore.setState({ noiseOff: event.off });
      return;
  }
}

/** What the native stream needs from the call it starts in; null when not in one. */
function streamContext(store: VoiceStore): StreamContext | null {
  const session = active;
  const { connectedChannelId, localIdentity } = store.getState();
  if (!session?.joined || session.disposed || connectedChannelId !== session.channelId || !localIdentity) return null;
  return {
    channelId: session.channelId,
    selfId: localIdentity,
    screenRoom: session.screenRoom,
    syncKey: () => session.encryption?.keys.syncNativeStreamKey() ?? Promise.resolve(),
    isCurrent: () => active === session && !session.disposed,
  };
}

/** The main window listens to the native engine and keeps its settings in step with the store. */
export function initNativeVoice(store: VoiceStore) {
  nativeVoice.onEvent((event) => handleNativeEvent(store, event))
    .catch((e) => dbg("voice", "Native voice events unavailable", e));
  initNativeStream(store, () => streamContext(store));
  const push = () => nativeVoice.configure(nativeSettings(store.getState().audioSettings))
    .catch((e) => dbg("voice", "Configuring native voice failed", e));
  void push();
  // The webview's sound on the output device voice uses, and again when devices come and go.
  void followChosenOutput(store);
  navigator.mediaDevices?.addEventListener?.("devicechange", () => void followChosenOutput(store));
  // Binding or clearing the push-to-talk key mid-call switches the engine's mode at once, as the
  // switch does (applyAudioSetting).
  let mode = inputMode(store.getState().audioSettings);
  useKeybindsStore.subscribe(({ keybinds }) => {
    const next = inputMode(store.getState().audioSettings, pushToTalkKey(keybinds));
    if (next === mode) return;
    mode = next;
    dbg("keys", `Input mode: ${next}`);
    nativeVoice.configure({ inputMode: next }).catch((e) => dbg("voice", "Switching the input mode failed", e));
  });
  store.subscribe((state, prev) => {
    if (state.audioSettings !== prev.audioSettings) mode = inputMode(state.audioSettings);
  });
  followCallLevel(store);
}

/**
 * The call's level (output-level.ts) on everything the webview plays for the call, at once and on
 * every change: screen share audio, the waiting-room loop, soundboard clips and intro and exit
 * sounds (the room's music follows it from the music store). The engine takes the speaker volume
 * and the deafen for voice itself.
 */
function followCallLevel(store: VoiceStore) {
  let level = callOutputLevel(store.getState());
  setCallLevel(level);
  store.subscribe((state) => {
    const next = callOutputLevel(state);
    if (next === level) return;
    level = next;
    active?.remoteAudio.setMasterVolume(next);
    rampLobbyMusic(store);
    setCallLevel(next);
  });
}
