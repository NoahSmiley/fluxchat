import { ExternalE2EEKeyProvider, Room, Track, type RoomOptions } from "livekit-client";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import { dbg } from "@/lib/debug.js";
import { exportKeyAsBase64 } from "@/lib/crypto.js";
import { playPresenceSound } from "@/lib/sounds.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { hasPushToTalk } from "@/stores/keybinds.js";
import { useSpotifyStore } from "@/stores/spotify/store.js";
import { DEFAULT_BITRATE, setAudioBitrate, startAdaptiveBitrate } from "./bitrate.js";
import { rampLobbyMusic, stopLobbyMusic, updateLobbyMusic } from "./lobby.js";
import { MicChain, captureOptions } from "./mic.js";
import { displayName, syncParticipants, syncScreenSharers } from "./participants.js";
import { RemoteAudio } from "./remote-audio.js";
import { bindScreenRoom, bindVoiceRoom } from "./room-events.js";
import { SCREEN_SHARE_PUBLISH_DEFAULTS } from "./screen-share.js";
import { saveAudioSettings } from "./settings.js";
import { startSpeakingMonitor } from "./speaking.js";
import type { AudioSettings, VoiceState, VoiceStore } from "./types.js";

type ChatStore = typeof import("@/stores/chat/store.js").useChatStore;
type E2EEOptions = NonNullable<RoomOptions["e2ee"]>;

/** Everything that lives exactly as long as one voice connection. */
class VoiceSession {
  room: Room | null = null;
  screenRoom: Room | null = null;
  mic: MicChain | null = null;
  readonly remoteAudio: RemoteAudio;
  /** Restored on undeafen, so deafening never unmutes someone who was muted. */
  mutedBeforeDeafen = false;
  disposed = false;
  private channelBitrate = DEFAULT_BITRATE;
  private stopAdaptiveBitrate: (() => void) | null = null;
  private stopSpeakingMonitor: (() => void) | null = null;
  private readonly workers: Worker[] = [];

  constructor(readonly channelId: string, private readonly store: VoiceStore) {
    const { audioSettings } = store.getState();
    this.remoteAudio = new RemoteAudio(audioSettings.speakerVolume, audioSettings.audioOutputDeviceId);
  }

  async createE2EE(serverKey: CryptoKey): Promise<E2EEOptions | undefined> {
    try {
      const keyProvider = new ExternalE2EEKeyProvider();
      await keyProvider.setKey(await exportKeyAsBase64(serverKey));
      const worker = new Worker(new URL("livekit-client/e2ee-worker", import.meta.url), { type: "module" });
      this.workers.push(worker);
      return { keyProvider, worker };
    } catch (e) {
      dbg("voice", "E2EE setup failed; joining unencrypted", e);
      return undefined;
    }
  }

  /** Mic processing, speaking indicators and adaptive bitrate, once the mic is published. */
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
    if (!this.room) return;
    setAudioBitrate(this.room, bitrate);
    if (this.stopAdaptiveBitrate) this.setAdaptiveBitrate(true);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSpeakingMonitor?.();
    this.stopAdaptiveBitrate?.();
    this.mic?.dispose();
    this.remoteAudio.dispose();
    stopLobbyMusic(this.store);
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
  if (channelId) gateway.send({ type: "voice_state_update", channelId, action: "join" });
  announcedChannelId = channelId;
}

/** After a gateway reconnect or server restart, the server needs to hear where we are again. */
export function reannounceVoiceState() {
  if (announcedChannelId) gateway.send({ type: "voice_state_update", channelId: announcedChannelId, action: "join" });
}

function disconnectedState(): Partial<VoiceState> {
  return {
    room: null,
    screenRoom: null,
    connectedChannelId: null,
    connecting: false,
    isMuted: false,
    isDeafened: false,
    participants: [],
    speakingUserIds: new Set<string>(),
    isScreenSharing: false,
    screenSharers: [],
    pinnedScreenShare: null,
  };
}

function voiceRoomOptions(settings: AudioSettings, bitrate: number, e2ee: E2EEOptions | undefined): RoomOptions {
  return {
    adaptiveStream: false,
    dynacast: true,
    audioCaptureDefaults: captureOptions(settings, !settings.noiseSuppression),
    publishDefaults: {
      audioPreset: { maxBitrate: bitrate },
      dtx: settings.dtx,
      red: true,
      forceStereo: false,
      stopMicTrackOnMute: false,
      ...SCREEN_SHARE_PUBLISH_DEFAULTS,
    },
    ...(e2ee && { e2ee }),
  };
}

export async function joinVoiceChannel(store: VoiceStore, channelId: string) {
  if (active?.channelId === channelId) return;
  const switching = active !== null;
  active?.dispose();
  const session = new VoiceSession(channelId, store);
  active = session;
  store.setState({ ...(switching && disconnectedState()), connecting: true, connectionError: null });

  try {
    const { token, url, screenToken, screenUrl } = await api.getVoiceToken(channelId);
    if (session.disposed) return;

    chatStore ??= (await import("@/stores/chat/store.js")).useChatStore;
    const { channels, activeServerId } = chatStore.getState();
    const bitrate = channels.find((c) => c.id === channelId)?.bitrate ?? DEFAULT_BITRATE;
    const serverKey = activeServerId ? useCryptoStore.getState().getServerKey(activeServerId) : null;
    const { audioSettings } = store.getState();

    const room = new Room(voiceRoomOptions(audioSettings, bitrate, serverKey ? await session.createE2EE(serverKey) : undefined));
    session.room = room;
    const hybrid = !!screenToken && !!screenUrl;
    bindVoiceRoom(room, {
      store,
      remoteAudio: session.remoteAudio,
      carriesScreenShare: !hybrid,
      onMicPublished: () => session.mic?.resync(),
      onDisconnected: () => {
        dbg("voice", "Voice room disconnected by the server or network");
        if (active === session) leaveVoiceChannel(store, { playSound: false });
      },
    });
    await room.connect(url, token);
    if (session.disposed) return;

    if (hybrid) {
      // Each room needs its own key provider and worker.
      const e2ee = serverKey ? await session.createE2EE(serverKey) : undefined;
      const screenRoom = new Room({
        adaptiveStream: false,
        dynacast: true,
        publishDefaults: SCREEN_SHARE_PUBLISH_DEFAULTS,
        ...(e2ee && { e2ee }),
      });
      session.screenRoom = screenRoom;
      bindScreenRoom(screenRoom, {
        store,
        remoteAudio: session.remoteAudio,
        onDisconnected: () => {
          if (session.screenRoom !== screenRoom) return;
          session.screenRoom = null;
          store.setState({ screenRoom: null, isScreenSharing: false, screenSharers: [], pinnedScreenShare: null });
        },
      });
      try {
        await screenRoom.connect(screenUrl, screenToken);
      } catch (e) {
        dbg("voice", "Screen share room unavailable; voice continues without screen share", e);
        session.screenRoom = null;
        screenRoom.removeAllListeners();
      }
      if (session.disposed) return;
    }

    await room.switchActiveDevice("audioinput", audioSettings.audioInputDeviceId || "default");
    await room.localParticipant.setMicrophoneEnabled(true);
    if (session.disposed) return;
    // Push-to-talk idles muted.
    const muted = hasPushToTalk();
    if (muted) room.localParticipant.setMicrophoneEnabled(false).catch((e) => dbg("voice", "Muting for push-to-talk failed", e));
    room.switchActiveDevice("audiooutput", audioSettings.audioOutputDeviceId || "default").catch(() => {});
    // Settings may have changed while we were connecting.
    session.startLocalAudio(room, store.getState().audioSettings, bitrate);

    const local = room.localParticipant;
    const channelParticipants = { ...store.getState().channelParticipants };
    if (announcedChannelId && channelParticipants[announcedChannelId]) {
      channelParticipants[announcedChannelId] = channelParticipants[announcedChannelId].filter((p) => p.userId !== local.identity);
    }
    channelParticipants[channelId] = [
      ...(channelParticipants[channelId] ?? []).filter((p) => p.userId !== local.identity),
      { userId: local.identity, username: displayName(local) },
    ];
    store.setState({
      ...disconnectedState(),
      room,
      screenRoom: session.screenRoom,
      connectedChannelId: channelId,
      isMuted: muted,
      channelParticipants,
    });
    syncParticipants(store);
    syncScreenSharers(store);
    updateLobbyMusic(store);
    playPresenceSound("join", useAuthStore.getState().user?.introSoundUrl);
    announce(channelId);
  } catch (err) {
    if (session.disposed) return;
    dbg("voice", "Joining voice failed", err);
    session.dispose();
    active = null;
    // A failed switch has already dropped the previous room.
    announce(null);
    store.setState({
      ...disconnectedState(),
      connectionError: err instanceof Error ? err.message : "Failed to connect to voice",
    });
  }
}

export function leaveVoiceChannel(store: VoiceStore, { playSound = true } = {}) {
  const session = active;
  active = null;
  session?.dispose();

  const { connectedChannelId, channelParticipants, room } = store.getState();
  if (session && playSound) playPresenceSound("leave", useAuthStore.getState().user?.exitSoundUrl);
  useSpotifyStore.getState().leaveSession();
  announce(null);

  const localId = room?.localParticipant.identity;
  const remaining = connectedChannelId && localId
    ? { [connectedChannelId]: (channelParticipants[connectedChannelId] ?? []).filter((p) => p.userId !== localId) }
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

/** Live-applies a changed audio setting to the current connection. */
export function applyAudioSetting(store: VoiceStore, key: keyof AudioSettings) {
  const { audioSettings: settings, isDeafened } = store.getState();
  const session = active;
  if (key === "speakerVolume") {
    session?.remoteAudio.setMasterVolume(isDeafened ? 0 : settings.speakerVolume);
    rampLobbyMusic(store);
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
      void session.mic?.setNoiseSuppression(settings.noiseSuppression).then((enabled) => {
        if (enabled) return;
        const reverted = { ...store.getState().audioSettings, noiseSuppression: false };
        store.setState({ audioSettings: reverted });
        saveAudioSettings(reverted);
      });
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
